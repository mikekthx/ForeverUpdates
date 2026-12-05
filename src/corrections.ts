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
import { fingerprintEdit } from "./lib/fingerprint";
import { stripMarkdown } from "./lib/markdown";
import { judgeCorrection } from "./llm/chain";
import type { Env } from "./types";

interface CorrectionRow {
  doc_key: string; added: string; removed: string; old_title: string | null; new_title: string | null; state: string; created_at: string;
  attempts: number; waiting: number; waited: number; doc_title: string; event_content: string; event_created: string; event_state: string;
}
interface AlertRow { id: string; source: string; title: string; url: string; content: string; summary: string | null; created_at: string }

type Guard = { sql: string; binds: unknown[] };
const ALWAYS: Guard = { sql: "1", binds: [] };
const changed = (r: D1Result | undefined) => (r?.meta?.changes ?? 0) > 0;
/** Alerts corrected per run: each costs 3 binds in the batch's as-read check (D1 allows 100 per statement). */
// shortcut: a 26th recent alert of the same post (none seen in 48 h) is never corrected; raise only with a split batch check.
const MAX_ALERTS = 25;
/** `o` is an older correction of the same document than `c` (rowid breaks a tie). */
const olderThan = (c: string) => `o.doc_key = ${c}.doc_key AND o.state = 'pending' AND (o.created_at < ${c}.created_at OR (o.created_at = ${c}.created_at AND o.rowid < ${c}.rowid))`;

export async function processCorrect(env: Env, eventId: string, _attempts: number): Promise<{ retryAfterSec?: number }> {
  const db = env.DB;
  // 1. Claim, unless an older change to the same document is still pending (A → B → C, in order).
  // The lease is this run's own (milliseconds, as alertEdits.ts): every write below requires it, so
  // a run that stalls past FANOUT_LEASE_MIN writes nothing once another run has reclaimed the row.
  const lease = new Date().toISOString().slice(0, 23).replace("T", " ");
  const [claim, rowRes] = await db.batch<any>([
    db.prepare(
      `UPDATE corrections SET claimed_at = ?
       WHERE event_id = ? AND state = 'pending' AND (claimed_at IS NULL OR claimed_at < datetime('now', ?))
         AND NOT EXISTS (SELECT 1 FROM corrections o WHERE ${olderThan("corrections")})`
    ).bind(lease, eventId, `-${FANOUT_LEASE_MIN} minutes`),
    db.prepare(
      `SELECT c.*, COALESCE(d.title, e.title) AS doc_title, e.content AS event_content, e.created_at AS event_created, e.state AS event_state,
         EXISTS (SELECT 1 FROM corrections o WHERE ${olderThan("c")}) AS waiting,
         c.created_at <= datetime('now', ?) AS waited
       FROM corrections c JOIN events e ON e.id = c.event_id LEFT JOIN documents d ON d.key = c.doc_key
       WHERE c.event_id = ?`
    ).bind(`-${GEMINI_WAIT_MIN} minutes`, eventId)
  ]);
  const row = rowRes.results?.[0] as CorrectionRow | undefined;
  const owned = (token: string): Guard => ({ sql: "EXISTS (SELECT 1 FROM corrections WHERE event_id = ? AND state = 'pending' AND claimed_at = ?)", binds: [eventId, token] });

  // 7. The held event: closed (no new notes) or released to classify. Each only while still held
  // (and while `guard`, an SQL condition with its bound values, holds).
  const close = (guard: Guard = ALWAYS) => db.prepare(
    `UPDATE events SET state = 'done', classified_by = 'correction' WHERE id = ? AND state = 'held' AND (${guard.sql})`
  ).bind(eventId, ...guard.binds);
  // Released, it's matched against crossposts as a new event is (src/work.ts), on the fingerprint of
  // its added lines (`fp`, its new notes' when a verdict picked them; SET reads the old row, so the
  // same value is bound into the match): the same notes already alerted or waiting from another copy
  // make it a duplicate.
  const dup = `(SELECT d.id FROM events d WHERE d.fingerprint = COALESCE(?, events.fingerprint) AND d.doc_key != events.doc_key
       AND d.created_at > datetime('now', '-${CROSSPOST_WINDOW_DAYS} days') AND (d.state = 'pending' OR (d.state = 'done' AND d.relevant = 1))
       ORDER BY d.created_at, d.id LIMIT 1)`;
  const release = (content: string | null = null, guard: Guard = ALWAYS, fp: string | null = null) => db.prepare(
    `UPDATE events SET duplicate_of = ${dup}, state = CASE WHEN ${dup} IS NULL THEN 'pending' ELSE 'duplicate' END,
       content = COALESCE(?, content), fingerprint = COALESCE(?, fingerprint), nudged_at = datetime('now')
     WHERE id = ? AND state = 'held' AND (${guard.sql}) RETURNING state`
  ).bind(fp, fp, content, fp, eventId, ...guard.binds);
  const pending = (r: D1Result | undefined) => (r?.results?.[0] as { state?: string } | undefined)?.state === "pending";
  // The document's next pending change, queued when this one finishes (the sweeper is the backstop).
  const next = db.prepare("SELECT event_id FROM corrections WHERE doc_key = ? AND state = 'pending' AND event_id != ? ORDER BY created_at, rowid LIMIT 1")
    .bind(row?.doc_key ?? "", eventId);
  const queueNext = async (r: D1Result | undefined) => {
    const id = (r?.results?.[0] as { event_id?: string } | undefined)?.event_id;
    if (!id) return;
    try { await env.WORK.send({ t: "correct", id }); }
    catch (err) { console.warn(`Correct enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
  };
  // An urgent-looking added line is never lost or held for long: without a verdict the event goes
  // out with every added line marked, as before corrections existed.
  const urgent = !!row && (JSON.parse(row.added) as ChangedLine[]).some(c => stripMarkdown(c.line).length >= WATCH_MIN_NEW_CHARS);
  const releaseOrClose = async (guard: Guard, ...after: D1PreparedStatement[]) => {
    const out = await db.batch([urgent ? release(null, guard) : close(guard), ...after]);
    if (urgent && pending(out[0])) await queueClassify(env, eventId);
    return out;
  };
  // Gives up on the correction (nothing to correct, or no usable answer); the change goes out or closes.
  const expire = async () => {
    const out = await releaseOrClose(owned(lease),
      db.prepare("UPDATE corrections SET state = 'expired', claimed_at = NULL WHERE event_id = ? AND state = 'pending' AND claimed_at = ?").bind(eventId, lease),
      next);
    if (changed(out[1])) await queueNext(out[2]);
  };

  if (!changed(claim) || !row) {
    if (row?.state !== "pending" || !row.waiting) return {};
    // Waiting behind an older change to the document, which queues this one when it finishes. Until
    // then nothing is retried (queue operations), except that an urgent-looking line goes out once it
    // has waited GEMINI_WAIT_MIN, as classify waits for Gemini; the correction runs later, in order.
    if (urgent && row.event_state === "held") {
      if (!row.waited) {
        const waitEnds = Date.parse(row.created_at.replace(" ", "T") + "Z") + GEMINI_WAIT_MIN * 60_000;
        return { retryAfterSec: Math.max(60, Math.ceil((waitEnds - Date.now()) / 1000)) };
      }
      await releaseOrClose(ALWAYS); // no claim here: `state = 'held'` makes it happen once
    }
    return {};
  }

  // 2-3. The alerts it can correct: recent alerts of this document or of the crossposts it copies.
  const { results } = await db.prepare(
    `SELECT a.id, a.source, a.title, a.url, a.content, a.summary, a.created_at FROM events a
     WHERE ${RECENT_ALERT} AND a.id != ?1 AND a.created_at <= ?2
       AND (a.doc_key = ?3 OR a.id IN (SELECT duplicate_of FROM events WHERE doc_key = ?3 AND duplicate_of IS NOT NULL))
     ORDER BY a.created_at, a.id LIMIT ${MAX_ALERTS}`
  ).bind(eventId, row.event_created, row.doc_key).all<AlertRow>();
  const alerts = results ?? [];
  if (!alerts.length) { await expire(); return {}; }

  // 4. Ask Gemini. The title as it was: the poller may already have stored a news article's new one.
  const input: CorrectionInput = {
    title: row.old_title ?? row.doc_title, newTitle: row.old_title && row.new_title ? row.new_title : null,
    added: JSON.parse(row.added), removed: JSON.parse(row.removed),
    alerts: alerts.map((a, ref) => ({ ref, title: a.title, shown: shownText(a.content), summary: a.summary ?? "" }))
  };
  const judged = await judgeCorrection(env, input);

  // 6. No answer. Counted only if it was unusable (not Gemini being down); an urgent-looking added
  // line goes out now, all lines marked as before, rather than waiting for Gemini.
  if (!("verdict" in judged)) {
    if (judged.badAnswer && row.attempts + 1 >= CORRECTION_MAX_BAD_ANSWERS) { await expire(); return {}; }
    const out = await db.batch([
      ...(urgent ? [release(null, owned(lease))] : []),
      db.prepare("UPDATE corrections SET attempts = attempts + ?, nudged_at = datetime('now'), claimed_at = NULL WHERE event_id = ? AND state = 'pending' AND claimed_at = ?")
        .bind(judged.badAnswer ? 1 : 0, eventId, lease)
    ]);
    if (urgent && pending(out[0])) await queueClassify(env, eventId);
    // A lost lease: another run has it now.
    return changed(out.at(-1)) ? { retryAfterSec: judged.retryAfterSec } : {};
  }

  // 5. Correct each alert whose text or title changes (a note alone never edits one). Only a change
  // to what it shows (a line above its cut, its TL;DR, its title) is an edit: PATCH and Edit message.
  // A line past the cut is corrected in the stored text quietly (the post, a click away, is fixed).
  const { verdict } = judged;
  const fixes = alerts.flatMap((a, ref) => {
    const content = applyCorrections(a.content, input, verdict, a.title);
    const title = verdict.titleCorrected ? retitle(a.title, row.old_title!, row.new_title!) : a.title;
    if (content === a.content && title === a.title) return [];
    const said = verdict.alerts.get(ref), summary = said ? said.summary : (a.summary ?? "");
    const now = new Date(Date.parse(a.created_at.replace(" ", "T") + "Z")); // as it was sent
    const payload = buildAlertPayload({ source: a.source, title, url: a.url, content, summary }, { now });
    const before = buildAlertPayload({ source: a.source, title: a.title, url: a.url, content: a.content, summary: a.summary ?? "" }, { now });
    const visible = JSON.stringify(payload.embeds) !== JSON.stringify(before.embeds);
    return [{ a, content, title, summary, note: said?.note ?? "", payload, visible }];
  });
  // One batch, all or nothing, so a lost run can't leave an alert corrected without its edit. Its
  // first statement checks once, before anything is written, that this run still holds its lease and
  // that every alert to correct still has the content and title read above (another job may have
  // just changed one); it then moves the lease to `ok`. Every later statement requires `ok`. A check
  // repeated per statement would instead see the alerts this batch had already corrected; this way
  // the order of the statements doesn't matter. Any change writes nothing, and the retry re-reads.
  const ok = `${lease} ok`;
  const asRead: Guard = !fixes.length ? ALWAYS : {
    sql: `(SELECT COUNT(*) FROM events WHERE ${fixes.map(() => "(id = ? AND content = ? AND title = ?)").join(" OR ")}) = ${fixes.length}`,
    binds: fixes.flatMap(f => [f.a.id, f.a.content, f.a.title])
  };
  const verified = owned(ok);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE corrections SET claimed_at = ? WHERE event_id = ? AND state = 'pending' AND claimed_at = ? AND ${asRead.sql}`)
      .bind(ok, eventId, lease, ...asRead.binds)
  ];
  // A visible change's note goes into the alert's open edit, or a new one due in EDIT_BATCH_MIN; every
  // corrected alert's stored broadcast gets the corrected payload (no new deliveries).
  const inserts: { at: number; id: string }[] = [];
  for (const f of fixes) {
    const editId = `${f.a.id}|${eventId}`;
    if (f.visible) {
      stmts.push(db.prepare(`UPDATE alert_edits SET notes = json_insert(notes, '$[#]', ?) WHERE alert_id = ? AND state = 'pending' AND ${verified.sql}`)
        .bind(f.note, f.a.id, ...verified.binds));
      inserts.push({ at: stmts.length, id: editId });
      stmts.push(db.prepare(
        `INSERT INTO alert_edits (id, alert_id, notes, due_at) SELECT ?, ?, json_array(?), datetime('now', ?)
         WHERE NOT EXISTS (SELECT 1 FROM alert_edits WHERE alert_id = ? AND state = 'pending') AND ${verified.sql}`
      ).bind(editId, f.a.id, f.note, `+${EDIT_BATCH_MIN} minutes`, f.a.id, ...verified.binds));
    }
    stmts.push(db.prepare(`UPDATE broadcasts SET payload = ? WHERE id = ? AND ${verified.sql}`).bind(JSON.stringify(f.payload), f.a.id, ...verified.binds));
    stmts.push(db.prepare(`UPDATE events SET content = ?, title = ?, summary = ? WHERE id = ? AND ${verified.sql}`)
      .bind(f.content, f.title, f.summary, f.a.id, ...verified.binds));
  }
  if (verdict.titleCorrected) {
    stmts.push(db.prepare(`UPDATE documents SET title = ? WHERE key = ? AND title = ? AND ${verified.sql}`)
      .bind(row.new_title, row.doc_key, row.old_title, ...verified.binds));
  }
  const newNotes = verdict.newNotes.map(i => input.added[i].line);
  const releasedAt = newNotes.length ? stmts.length : -1;
  stmts.push(newNotes.length
    ? release(remarkNewNotes(row.event_content, newNotes), verified, await fingerprintEdit(row.doc_title, newNotes))
    : close(verified));
  const finishedAt = stmts.length;
  stmts.push(db.prepare(
    `UPDATE corrections SET state = CASE WHEN claimed_at = ? THEN 'done' ELSE state END, claimed_at = NULL
     WHERE event_id = ? AND state = 'pending' AND claimed_at IN (?, ?)`
  ).bind(ok, eventId, lease, ok));
  stmts.push(next);
  const out = await db.batch(stmts);
  const applied = changed(out[0]);

  // If a send fails (or this run stops here), the sweeper queues the due edit (nudged_at is NULL)
  // and, after NUDGE_AFTER_MIN, the pending event.
  for (const { at, id } of inserts) {
    if (!changed(out[at])) continue;
    try { await env.WORK.send({ t: "edit", id }, { delaySeconds: EDIT_BATCH_MIN * 60 }); }
    catch (err) { console.warn(`Edit enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
  }
  if (releasedAt >= 0 && pending(out[releasedAt])) await queueClassify(env, eventId);
  if (applied) await queueNext(out.at(-1));
  // An alert changed meanwhile: try again soon (a lost lease means another run has it).
  return applied || !changed(out[finishedAt]) ? {} : { retryAfterSec: 30 };
}

async function queueClassify(env: Env, id: string): Promise<void> {
  try { await env.CLASSIFY.send({ id }); }
  catch (err) { console.warn(`Classify enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
}
