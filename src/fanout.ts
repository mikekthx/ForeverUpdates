/**
 * Alerts and digests for other servers' channels (added through the public "Add to Discord" page).
 *
 * The owner's channel (DISCORD_WEBHOOK_URL) keeps its own path. For the other channels, each alert
 * or digest is stored once as a broadcast, with one delivery row per channel, written in the same
 * D1 batch that decides to send it. Work-queue "fanout" messages then post to FANOUT_PER_MESSAGE
 * channels each (Workers Free allows 50 subrequests per invocation), chaining one message to the
 * next until every channel has it. A delivery is claimed before it's posted, so two runs never post
 * the same one; the poller's sweeper restarts a chain that stopped.
 */

import { FANOUT_LEASE_MIN, FANOUT_MAX_ATTEMPTS, FANOUT_PER_MESSAGE, NUDGE_AFTER_MIN } from "./config";
import { bumpCounter, placeholders } from "./db";
import { DiscordError, editDiscordMessage, postDiscord } from "./discord";
import { errMessage } from "./http";
import { editNoticePayload, messageLink, webhookUrl, withRole } from "./lib/discord";
import { clip } from "./lib/text";
import type { Env } from "./types";

export type BroadcastKind = "alert" | "digest" | "edit";

/**
 * Statements that store a broadcast and a pending delivery for every subscribed channel; nothing
 * when there are none. `guard` is an SQL condition (with its bound values) that must also hold, so
 * the broadcast can depend on another statement of the same batch. Idempotent: a second call
 * updates the stored message but never adds a second delivery to a channel. The second
 * statement's `meta.changes` is the number of new deliveries.
 */
export function broadcastStmts(
  db: D1Database, id: string, kind: BroadcastKind, payload: Record<string, unknown>,
  guard: { sql: string; binds: unknown[] } = { sql: "1", binds: [] }
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    // (An INSERT ... SELECT needs its WHERE for SQLite to read ON CONFLICT as an upsert.)
    db.prepare(
      `INSERT INTO broadcasts (id, kind, payload) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM webhooks) AND (${guard.sql})
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`
    ).bind(id, kind, JSON.stringify(payload), ...guard.binds),
    db.prepare(
      `INSERT OR IGNORE INTO deliveries (broadcast_id, webhook_id) SELECT ?, id FROM webhooks WHERE (${guard.sql})`
    ).bind(id, ...guard.binds)
  ];
}

/** Starts sending broadcasts. If the queue is unavailable, the sweeper starts them later. */
export async function startFanout(env: Env, ids: string[]): Promise<void> {
  if (!ids.length) return;
  try { await env.WORK.sendBatch(ids.map(id => ({ body: { t: "fanout" as const, id } }))); }
  catch (err) { console.warn(`Fanout enqueue failed for ${ids.join(", ")}; sweeper will retry:`, errMessage(err)); }
}

interface Claimed {
  webhook_id: string; token: string; role_id: string | null; guild_id: string | null; attempts: number;
  message_id: string | null; channel_id: string | null;   // an edit: where that channel's alert is
}

/**
 * For an edit delivery `d`: another edit of the same alert is in flight to that channel (claimed
 * within the lease, not finished). Such a delivery isn't claimed, so an older edit's PATCH can't land
 * after a newer one's. (A run stalled past the lease is the known at-least-once limit.) False for
 * other kinds. FANOUT_LEASE_MIN is a constant, not input.
 */
const EDIT_IN_FLIGHT = `EXISTS (
  SELECT 1 FROM deliveries o JOIN broadcasts ob ON ob.id = o.broadcast_id
  WHERE o.webhook_id = d.webhook_id AND o.broadcast_id != d.broadcast_id AND o.state = 'pending'
    AND o.claim IS NOT NULL AND o.claimed_at >= datetime('now', '-${FANOUT_LEASE_MIN} minutes') AND ob.kind = 'edit'
    AND json_extract(ob.payload, '$.alertId') = (SELECT json_extract(payload, '$.alertId') FROM broadcasts WHERE id = d.broadcast_id AND kind = 'edit'))`;

/** Pending deliveries of a broadcast that no live claim holds: `n` ready now, `blocked` behind another edit. */
const remainingStmt = (db: D1Database, id: string) => db.prepare(
  `SELECT COALESCE(SUM(NOT ${EDIT_IN_FLIGHT}), 0) AS n, COALESCE(SUM(${EDIT_IN_FLIGHT}), 0) AS blocked
   FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id
   WHERE d.broadcast_id = ? AND d.state = 'pending' AND (d.claimed_at IS NULL OR d.claimed_at < datetime('now', ?))`
).bind(id, `-${FANOUT_LEASE_MIN} minutes`);

/** Queues the next part: now if channels are ready, in a minute if they only wait for another edit. */
function nextPart(env: Env, id: string, remaining: { n?: number; blocked?: number } | undefined): Promise<void> | null {
  if (Number(remaining?.n ?? 0) > 0) return env.WORK.send({ t: "fanout", id });
  if (Number(remaining?.blocked ?? 0) > 0) return env.WORK.send({ t: "fanout", id }, { delaySeconds: 60 });
  return null;
}

/** Posts one broadcast to up to FANOUT_PER_MESSAGE channels, then queues the next part if any remain. */
export async function processFanout(env: Env, id: string): Promise<void> {
  const db = env.DB;
  const claim = crypto.randomUUID();
  const [, claimedRes, broadcastRes, , remainingRes] = await db.batch<any>([
    db.prepare(
      // A digest is marked sent before it's posted: if this run stops after Discord took it, it's
      // never posted again (at most once, like the owner's channel). An alert stays pending.
      `UPDATE deliveries SET claim = ?1, claimed_at = datetime('now'), attempts = attempts + 1,
         state = CASE WHEN (SELECT kind FROM broadcasts WHERE id = ?2) = 'digest' THEN 'sent' ELSE state END,
         last_error = CASE WHEN (SELECT kind FROM broadcasts WHERE id = ?2) = 'digest' THEN 'maybe posted: run stopped' ELSE last_error END
       WHERE rowid IN (
         SELECT d.rowid FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id
         WHERE d.broadcast_id = ?2 AND d.state = 'pending'
           AND (d.claimed_at IS NULL OR d.claimed_at < datetime('now', ?3)) AND NOT ${EDIT_IN_FLIGHT}
         -- An edit is up to three requests per channel (edit the alert, post the Edit message, and
         -- edit it again if the alert changed meanwhile).
         ORDER BY d.created_at LIMIT CASE WHEN (SELECT kind FROM broadcasts WHERE id = ?2) = 'edit' THEN CAST(?4 AS INTEGER) / 3 ELSE ?4 END)`
    ).bind(claim, id, `-${FANOUT_LEASE_MIN} minutes`, FANOUT_PER_MESSAGE),
    db.prepare(
      `SELECT d.webhook_id, d.attempts, w.token, w.role_id, w.guild_id, m.message_id, m.channel_id
       FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id
       LEFT JOIN alert_messages m ON m.webhook_id = d.webhook_id
         AND m.alert_id = (SELECT json_extract(payload, '$.alertId') FROM broadcasts WHERE id = ?2)
       WHERE d.claim = ?1`
    ).bind(claim, id),
    // An edit PATCHes the alert as it is now: its broadcast's payload, which corrections keep up to
    // date, so an older edit's retry can't undo a newer one.
    db.prepare(
      `SELECT b.kind, b.payload, a.payload AS alert_payload FROM broadcasts b
       LEFT JOIN broadcasts a ON b.kind = 'edit' AND a.id = json_extract(b.payload, '$.alertId') AND a.kind = 'alert'
       WHERE b.id = ?`
    ).bind(id),
    db.prepare("UPDATE broadcasts SET nudged_at = datetime('now') WHERE id = ?").bind(id),
    remainingStmt(db, id)
  ]);
  const rows = (claimedRes.results ?? []) as Claimed[];
  const broadcast = broadcastRes.results?.[0] as { kind: BroadcastKind; payload: string; alert_payload: string | null } | undefined;
  if (!broadcast) return; // pruned
  if (!rows.length) {
    // Every channel left waits for another edit of this alert: this part comes back for them.
    try { await nextPart(env, id, remainingRes.results?.[0]); }
    catch (err) { console.warn(`Fanout re-enqueue failed for ${id}; sweeper will retry:`, errMessage(err)); }
    return;
  }

  const payload = JSON.parse(broadcast.payload) as Record<string, unknown>;
  const isEdit = broadcast.kind === "edit";
  const send = async (r: Claimed): Promise<{ id: string; channelId: string } | null> => {
    const url = webhookUrl(r.webhook_id, r.token);
    // No inline waits: a rate-limited channel is retried by a later message instead.
    if (!isEdit) return postDiscord(url, withRole(payload, broadcast.kind === "alert" ? r.role_id : null), 0, { wait: broadcast.kind === "alert" });
    if (!r.message_id) return null; // marked failed below
    const edit = payload as { alert: Record<string, unknown>; title: string; notes: string[] };
    // No role, as the frozen copy: the stored alert has no `content`, so the role mention is untouched.
    await editDiscordMessage(url, r.message_id, broadcast.alert_payload ? JSON.parse(broadcast.alert_payload) : edit.alert);
    const link = r.guild_id && r.channel_id ? messageLink(r.guild_id, r.channel_id, r.message_id) : null;
    await postDiscord(url, editNoticePayload(edit.title, link, edit.notes), 0);
    return null;
  };
  const outcomes = await Promise.allSettled(rows.map(send));
  // Another job may have corrected the alert again and PATCHed it while these requests were in
  // flight: if the stored alert changed since it was read, PATCH the current one once more.
  if (isEdit && broadcast.alert_payload) {
    const alertId = (payload as { alertId?: string }).alertId ?? "";
    const now = (await db.prepare("SELECT payload FROM broadcasts WHERE id = ? AND kind = 'alert'").bind(alertId).first<{ payload: string }>())?.payload;
    if (now && now !== broadcast.alert_payload) {
      const again = await Promise.allSettled(rows.map((r, i) => outcomes[i].status === "fulfilled" && r.message_id
        ? editDiscordMessage(webhookUrl(r.webhook_id, r.token), r.message_id, JSON.parse(now)) : Promise.resolve()));
      again.forEach((o, i) => { if (o.status === "rejected") console.warn(`Re-edit of ${id} for ${rows[i].webhook_id} failed:`, errMessage(o.reason)); });
    }
  }

  const stmts: D1PreparedStatement[] = [];
  const sent: string[] = [];
  let retries = 0, retryAfterSec = 0;
  // A failed edit attempt is finished: it lets go of its claim (claimed_at still delays its retry),
  // so it doesn't hold back a newer edit to that channel.
  const setState = (r: Claimed, state: "pending" | "sent" | "failed", error: string | null) => stmts.push(
    db.prepare("UPDATE deliveries SET state = ?, last_error = ?, claim = CASE WHEN ? THEN NULL ELSE claim END WHERE broadcast_id = ? AND webhook_id = ? AND claim = ?")
      .bind(state, error && clip(error, 300), isEdit && state === "pending" ? 1 : 0, id, r.webhook_id, claim));
  outcomes.forEach((o, i) => {
    const r = rows[i];
    if (isEdit && !r.message_id) { setState(r, "failed", "no message"); return; }
    if (o.status === "fulfilled") {
      sent.push(r.webhook_id);
      if (o.value) stmts.push(db.prepare("INSERT OR REPLACE INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, ?, ?, ?)").bind(id, r.webhook_id, o.value.id, o.value.channelId));
      return;
    }
    const err = o.reason;
    const msg = errMessage(err);
    // The channel deleted its alert: nothing to edit there. The webhook itself is fine.
    if (isEdit && err instanceof DiscordError && err.messageGone) { setState(r, "failed", "message deleted"); return; }
    if (err instanceof DiscordError && err.gone) {
      // The server removed the webhook: forget the channel.
      console.log(`Webhook ${r.webhook_id} is gone (${err.status}); removing that channel`);
      stmts.push(db.prepare("DELETE FROM deliveries WHERE webhook_id = ?").bind(r.webhook_id));
      stmts.push(db.prepare("DELETE FROM webhooks WHERE id = ?").bind(r.webhook_id));
      return;
    }
    stmts.push(db.prepare("UPDATE webhooks SET last_error = ? WHERE id = ?").bind(clip(msg, 300), r.webhook_id));
    const rateLimited = err instanceof DiscordError && err.status === 429;
    if (err instanceof DiscordError && err.refused && !rateLimited) { setState(r, "failed", msg); return; }
    // A digest is posted at most once: after no answer or a 5xx it may have been posted. A 429 means
    // it wasn't, so it goes back to pending. A duplicate alert is better than a missed one.
    if (broadcast.kind === "digest" && !rateLimited) { setState(r, "sent", `maybe posted: ${msg}`); return; }
    if (r.attempts >= FANOUT_MAX_ATTEMPTS) { setState(r, "failed", msg); return; }
    setState(r, "pending", msg);
    retries++;
    if (rateLimited) retryAfterSec = Math.max(retryAfterSec, err.retryAfterSec ?? 0);
  });
  if (sent.length) {
    stmts.push(db.prepare(
      `UPDATE deliveries SET state = 'sent', last_error = NULL WHERE broadcast_id = ? AND claim = ? AND webhook_id IN (${placeholders(sent.length)})`
    ).bind(id, claim, ...sent));
    stmts.push(db.prepare(
      `UPDATE webhooks SET last_ok_at = datetime('now'), last_error = NULL WHERE id IN (${placeholders(sent.length)})`
    ).bind(...sent));
  }
  stmts.push(remainingStmt(db, id));
  const results = await db.batch<any>(stmts);
  await bumpCounter(db, `fanout:${broadcast.kind}`, sent.length);

  // Channels ready now (never tried, or an earlier claim expired): next part now; channels waiting
  // for another edit: in a minute. Channels that failed in this run: one message after their claim
  // expires, within the sweeper's window so the two don't overlap.
  const sends: Promise<void>[] = [];
  const next = nextPart(env, id, results.at(-1)?.results?.[0]);
  if (next) sends.push(next);
  if (retries > 0) {
    const delaySeconds = Math.min(Math.max(retryAfterSec, FANOUT_LEASE_MIN * 60 + 10), (NUDGE_AFTER_MIN - 5) * 60);
    sends.push(env.WORK.send({ t: "fanout", id }, { delaySeconds }));
  }
  for (const r of await Promise.allSettled(sends)) {
    if (r.status === "rejected") console.warn(`Fanout re-enqueue failed for ${id}; sweeper will retry:`, errMessage(r.reason));
  }
}

/** Sweeper: broadcasts with deliveries still pending that no queue message has touched for a while (last day only). */
export function staleBroadcastsStmt(db: D1Database, limit: number): D1PreparedStatement {
  return db.prepare(
    `SELECT b.id FROM broadcasts b
     WHERE b.created_at > datetime('now', '-1 day')
       AND COALESCE(b.nudged_at, b.created_at) < datetime('now', ?)
       AND EXISTS (SELECT 1 FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.broadcast_id = b.id AND d.state = 'pending')
     LIMIT ?`
  ).bind(`-${NUDGE_AFTER_MIN} minutes`, limit);
}
