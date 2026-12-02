/**
 * The correct job: Blizzard changed a post whose alert can still be edited, and the change is held
 * (events.state = 'held') until Gemini sorts its lines. Corrected lines fix each recent alert's
 * stored text and queue an alert edit (src/alertEdits.ts); real new notes are released to classify,
 * marked [NEW] alone, as an "(updated)" item. One document's changes run oldest first.
 */

import { CORRECTION_MAX_BAD_ANSWERS, CROSSPOST_WINDOW_DAYS, EDIT_BATCH_MIN, FANOUT_LEASE_MIN, GEMINI_WAIT_MIN, WATCH_MIN_NEW_CHARS } from "./config";
import { RECENT_ALERT } from "./db";
import { errMessage } from "./http";
import { type CorrectionInput, applyCorrections, remarkNewNotes, retitle, shownText } from "./lib/corrections";
import type { ChangedLine } from "./lib/diff";
import { buildAlertPayload } from "./lib/discord";
import { stripMarkdown } from "./lib/markdown";
import { judgeCorrection } from "./llm/chain";
import type { Env } from "./types";

interface CorrectionRow {
  doc_key: string; added: string; removed: string; old_title: string | null; new_title: string | null; state: string;
  attempts: number; waiting: number; waited: number; doc_title: string; event_content: string; event_created: string; event_state: string;
}
interface AlertRow { id: string; source: string; title: string; url: string; content: string; summary: string | null; created_at: string }

type Guard = { sql: string; binds: unknown[] };
const ALWAYS: Guard = { sql: "1", binds: [] };
const changed = (r: D1Result | undefined) => (r?.meta?.changes ?? 0) > 0;

export async function processCorrect(env: Env, eventId: string, _attempts: number): Promise<{ retryAfterSec?: number }> {
  const db = env.DB;
  // 1. Claim, unless an older change to the same document is still pending (A → B → C, in order).
  const [claim, rowRes] = await db.batch<any>([
    db.prepare(
      `UPDATE corrections SET claimed_at = datetime('now')
       WHERE event_id = ? AND state = 'pending' AND (claimed_at IS NULL OR claimed_at < datetime('now', ?))
         AND NOT EXISTS (SELECT 1 FROM corrections o WHERE o.doc_key = corrections.doc_key AND o.state = 'pending' AND o.created_at < corrections.created_at)`
    ).bind(eventId, `-${FANOUT_LEASE_MIN} minutes`),
    db.prepare(
      `SELECT c.*, COALESCE(d.title, e.title) AS doc_title, e.content AS event_content, e.created_at AS event_created, e.state AS event_state,
         EXISTS (SELECT 1 FROM corrections o WHERE o.doc_key = c.doc_key AND o.state = 'pending' AND o.created_at < c.created_at) AS waiting,
         c.created_at < datetime('now', ?) AS waited
       FROM corrections c JOIN events e ON e.id = c.event_id LEFT JOIN documents d ON d.key = c.doc_key
       WHERE c.event_id = ?`
    ).bind(`-${GEMINI_WAIT_MIN} minutes`, eventId)
  ]);
  const row = rowRes.results?.[0] as CorrectionRow | undefined;

  // 7. The held event: closed (no new notes) or released to classify. Each only while still held
  // (and while `guard`, an SQL condition with its bound values, holds).
  const close = (guard: Guard = ALWAYS) => db.prepare(
    `UPDATE events SET state = 'done', classified_by = 'correction' WHERE id = ? AND state = 'held' AND (${guard.sql})`
  ).bind(eventId, ...guard.binds);
  // Released, it's matched against crossposts as a new event is (src/work.ts), on the fingerprint of
  // its added lines: the same notes already alerted or waiting from another copy make it a duplicate.
  const dup = `(SELECT d.id FROM events d WHERE d.fingerprint = events.fingerprint AND d.doc_key != events.doc_key
       AND d.created_at > datetime('now', '-${CROSSPOST_WINDOW_DAYS} days') AND (d.state = 'pending' OR (d.state = 'done' AND d.relevant = 1))
       ORDER BY d.created_at, d.id LIMIT 1)`;
  const release = (content: string | null = null, guard: Guard = ALWAYS) => db.prepare(
    `UPDATE events SET duplicate_of = ${dup}, state = CASE WHEN ${dup} IS NULL THEN 'pending' ELSE 'duplicate' END,
       content = COALESCE(?, content), nudged_at = datetime('now')
     WHERE id = ? AND state = 'held' AND (${guard.sql}) RETURNING state`
  ).bind(content, eventId, ...guard.binds);
  const pending = (r: D1Result | undefined) => (r?.results?.[0] as { state?: string } | undefined)?.state === "pending";
  const expire = db.prepare("UPDATE corrections SET state = 'expired', claimed_at = NULL WHERE event_id = ?").bind(eventId);
  // An urgent-looking added line is never lost or held for long: without a verdict the event goes
  // out with every added line marked, as before corrections existed.
  const urgent = !!row && (JSON.parse(row.added) as ChangedLine[]).some(c => stripMarkdown(c.line).length >= WATCH_MIN_NEW_CHARS);
  const releaseOrClose = async (...also: D1PreparedStatement[]) => {
    const out = await db.batch([...also, urgent ? release() : close()]);
    if (urgent && pending(out.at(-1))) await queueClassify(env, eventId);
  };

  if (!changed(claim) || !row) {
    if (row?.state !== "pending" || !row.waiting) return {};
    // Waiting behind an older change to the document (Gemini down): an urgent-looking line goes out
    // once it has waited GEMINI_WAIT_MIN, as classify waits for Gemini; the correction runs later, in order.
    if (urgent && row.waited && row.event_state === "held") await releaseOrClose();
    return { retryAfterSec: 60 };
  }

  // 2-3. The alerts it can correct: recent alerts of this document or of the crossposts it copies.
  const { results } = await db.prepare(
    `SELECT a.id, a.source, a.title, a.url, a.content, a.summary, a.created_at FROM events a
     WHERE ${RECENT_ALERT} AND a.id != ?1 AND a.created_at <= ?2
       AND (a.doc_key = ?3 OR a.id IN (SELECT duplicate_of FROM events WHERE doc_key = ?3 AND duplicate_of IS NOT NULL))
     ORDER BY a.created_at, a.id`
  ).bind(eventId, row.event_created, row.doc_key).all<AlertRow>();
  const alerts = results ?? [];
  if (!alerts.length) { await releaseOrClose(expire); return {}; }

  // 4. Ask Gemini.
  const input: CorrectionInput = {
    title: row.doc_title, newTitle: row.old_title && row.new_title ? row.new_title : null,
    added: JSON.parse(row.added), removed: JSON.parse(row.removed),
    alerts: alerts.map((a, ref) => ({ ref, title: a.title, shown: shownText(a.content), summary: a.summary ?? "" }))
  };
  const judged = await judgeCorrection(env, input);

  // 6. No answer. Counted only if it was unusable (not Gemini being down); an urgent-looking added
  // line goes out now, all lines marked as before, rather than waiting for Gemini.
  if (!("verdict" in judged)) {
    if (judged.badAnswer && row.attempts + 1 >= CORRECTION_MAX_BAD_ANSWERS) { await releaseOrClose(expire); return {}; }
    const out = await db.batch([
      db.prepare("UPDATE corrections SET attempts = attempts + ?, nudged_at = datetime('now'), claimed_at = NULL WHERE event_id = ?")
        .bind(judged.badAnswer ? 1 : 0, eventId),
      ...(urgent ? [release()] : [])
    ]);
    if (pending(out[1])) await queueClassify(env, eventId);
    return { retryAfterSec: judged.retryAfterSec };
  }

  // 5. Correct each alert whose visible text or title changes (a note alone never edits one).
  const { verdict } = judged;
  const fixes = alerts.flatMap((a, ref) => {
    const content = applyCorrections(a.content, input, verdict);
    const title = verdict.titleCorrected ? retitle(a.title, row.old_title!, row.new_title!) : a.title;
    if (shownText(content) === shownText(a.content) && title === a.title) return [];
    const said = verdict.alerts.get(ref);
    return [{ a, content, title, summary: said ? said.summary : (a.summary ?? ""), note: said?.note ?? "" }];
  });
  // One batch, so a lost run can't leave an alert corrected without its edit. Each alert's note (into
  // its open edit, or a new one due in EDIT_BATCH_MIN) and stored broadcast (payload only: no new
  // deliveries) are guarded on its text as read above, since another job may have just changed it;
  // the alert's own UPDATE comes last, so those guards still see the old row.
  const stmts: D1PreparedStatement[] = [];
  const alertUpdates: number[] = [];
  const inserts: { at: number; id: string }[] = [];
  for (const f of fixes) {
    const asRead: Guard = { sql: "EXISTS (SELECT 1 FROM events WHERE id = ? AND content = ? AND title = ?)", binds: [f.a.id, f.a.content, f.a.title] };
    const sentAt = new Date(Date.parse(f.a.created_at.replace(" ", "T") + "Z"));
    const payload = buildAlertPayload({ source: f.a.source, title: f.title, url: f.a.url, content: f.content, summary: f.summary }, { now: sentAt });
    const editId = `${f.a.id}|${eventId}`;
    stmts.push(db.prepare(`UPDATE alert_edits SET notes = json_insert(notes, '$[#]', ?) WHERE alert_id = ? AND state = 'pending' AND ${asRead.sql}`)
      .bind(f.note, f.a.id, ...asRead.binds));
    inserts.push({ at: stmts.length, id: editId });
    stmts.push(db.prepare(
      `INSERT INTO alert_edits (id, alert_id, notes, due_at) SELECT ?, ?, json_array(?), datetime('now', ?)
       WHERE NOT EXISTS (SELECT 1 FROM alert_edits WHERE alert_id = ? AND state = 'pending') AND ${asRead.sql}`
    ).bind(editId, f.a.id, f.note, `+${EDIT_BATCH_MIN} minutes`, f.a.id, ...asRead.binds));
    stmts.push(db.prepare(`UPDATE broadcasts SET payload = ? WHERE id = ? AND ${asRead.sql}`).bind(JSON.stringify(payload), f.a.id, ...asRead.binds));
    alertUpdates.push(stmts.length);
    stmts.push(db.prepare("UPDATE events SET content = ?, title = ?, summary = ? WHERE id = ? AND content = ? AND title = ?")
      .bind(f.content, f.title, f.summary, f.a.id, f.a.content, f.a.title));
  }
  // The rest only if every alert now holds its corrected text; otherwise it's retried soon, and
  // alerts corrected now show no change then while the rest are applied to their fresh text.
  const allApplied: Guard = !fixes.length ? ALWAYS : {
    sql: `(SELECT COUNT(*) FROM events WHERE ${fixes.map(() => "(id = ? AND content = ? AND title = ?)").join(" OR ")}) = ${fixes.length}`,
    binds: fixes.flatMap(f => [f.a.id, f.content, f.title])
  };
  if (verdict.titleCorrected) {
    stmts.push(db.prepare(`UPDATE documents SET title = ? WHERE key = ? AND title = ? AND ${allApplied.sql}`)
      .bind(row.new_title, row.doc_key, row.old_title, ...allApplied.binds));
  }
  const newNotes = verdict.newNotes.map(i => input.added[i].line);
  const releasedAt = newNotes.length ? stmts.length : -1;
  stmts.push(newNotes.length
    ? release(remarkNewNotes(row.event_content, newNotes), allApplied)
    : close(allApplied));
  stmts.push(db.prepare(
    `UPDATE corrections SET state = CASE WHEN ${allApplied.sql} THEN 'done' ELSE state END, claimed_at = NULL
     WHERE event_id = ? AND state = 'pending'`
  ).bind(...allApplied.binds, eventId));
  const out = await db.batch(stmts);

  // If a send fails (or this run stops here), the sweeper queues the due edit (nudged_at is NULL)
  // and, after NUDGE_AFTER_MIN, the pending event.
  for (const { at, id } of inserts) {
    if (!changed(out[at])) continue;
    try { await env.WORK.send({ t: "edit", id }, { delaySeconds: EDIT_BATCH_MIN * 60 }); }
    catch (err) { console.warn(`Edit enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
  }
  if (releasedAt >= 0 && pending(out[releasedAt])) await queueClassify(env, eventId);
  return alertUpdates.every(i => changed(out[i])) ? {} : { retryAfterSec: 30 };
}

async function queueClassify(env: Env, id: string): Promise<void> {
  try { await env.CLASSIFY.send({ id }); }
  catch (err) { console.warn(`Classify enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
}
