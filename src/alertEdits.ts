/**
 * Alert edits: when Blizzard corrects a post that already alerted, the notes gathered over
 * EDIT_BATCH_MIN go out as one edit. Each channel's copy of the alert is edited and a short
 * "✏️ Edit:" message linking to it is posted under it. Other servers' channels go through a
 * broadcast of kind "edit" (src/fanout.ts); the owner's channel is handled here.
 */

import { ALERT_MAX_ATTEMPTS, FANOUT_LEASE_MIN, NUDGE_AFTER_MIN } from "./config";
import { kvGet, kvSet } from "./db";
import { DiscordError, editDiscordMessage, getWebhookInfo, postDiscord } from "./discord";
import { broadcastStmts, startFanout } from "./fanout";
import { errMessage } from "./http";
import { buildAlertPayload, editNoticePayload, messageLink } from "./lib/discord";
import type { Env } from "./types";

interface EditRow { id: string; alert_id: string; notes: string; state: string; owner_state: string; due_at: string; attempts: number; claimed_at: string | null }
interface EventRow { source: string; title: string; url: string; content: string; summary: string | null; created_at: string }
interface MessageRow { message_id: string; channel_id: string }

const utcMs = (sqlite: string) => Date.parse(sqlite.replace(" ", "T") + "Z");
/** The alert as it is now, without a role: `content` is left out, so an edit never touches the role mention. */
const alertPayload = (e: EventRow) => buildAlertPayload({ ...e, summary: e.summary ?? "" }, { now: new Date(utcMs(e.created_at)) });

/**
 * The edit broadcast and one pending delivery per channel the alert went to, written only while
 * this run's claim holds (the row is 'sending' with `claimedAt`). No broadcast when the alert went
 * to no other channel. The second statement's `meta.changes` is the number of new deliveries.
 */
export function editBroadcastStmts(
  db: D1Database, id: string, alertId: string,
  payload: { alertId: string; alert: Record<string, unknown>; title: string; notes: string[] }, claimedAt: string
): [D1PreparedStatement, D1PreparedStatement] {
  const guard = { sql: "EXISTS (SELECT 1 FROM alert_edits WHERE id = ? AND state = 'sending' AND claimed_at = ?)", binds: [id, claimedAt] };
  const channels = "EXISTS (SELECT 1 FROM alert_messages m JOIN webhooks w ON w.id = m.webhook_id WHERE m.alert_id = ?)";
  return [
    broadcastStmts(db, `edit:${id}`, "edit", payload, { sql: `${guard.sql} AND ${channels}`, binds: [...guard.binds, alertId] })[0],
    db.prepare(
      `INSERT OR IGNORE INTO deliveries (broadcast_id, webhook_id)
       SELECT ?, m.webhook_id FROM alert_messages m JOIN webhooks w ON w.id = m.webhook_id WHERE m.alert_id = ? AND (${guard.sql})`
    ).bind(`edit:${id}`, alertId, ...guard.binds)
  ];
}

/** The owner's server, for message links (kv "owner:guild:<webhook id>"); null if Discord won't say. */
export async function ownerGuildId(env: Env): Promise<string | null> {
  const hookId = env.DISCORD_WEBHOOK_URL.match(/\/webhooks\/(\d+)\//)?.[1];
  if (!hookId) return null;
  const key = `owner:guild:${hookId}`;
  try {
    const cached = await kvGet(env.DB, key);
    if (cached) return cached;
    const { guildId } = await getWebhookInfo(env.DISCORD_WEBHOOK_URL);
    if (guildId) await kvSet(env.DB, key, guildId);
    return guildId;
  } catch (err) {
    console.warn("Owner guild lookup failed:", errMessage(err));
    return null;
  }
}

/** Sends one alert edit: freezes its notes, fans out to other servers, then edits the owner's channel. */
export async function processAlertEdit(env: Env, id: string, attempts: number): Promise<{ retryAfterSec?: number }> {
  const db = env.DB;
  const [rowRes, eventRes, ownerRes] = await db.batch<any>([
    db.prepare("SELECT * FROM alert_edits WHERE id = ?").bind(id),
    db.prepare("SELECT e.source, e.title, e.url, e.content, e.summary, e.created_at FROM alert_edits a JOIN events e ON e.id = a.alert_id WHERE a.id = ?").bind(id),
    db.prepare("SELECT m.message_id, m.channel_id FROM alert_edits a JOIN alert_messages m ON m.alert_id = a.alert_id AND m.webhook_id = '' WHERE a.id = ?").bind(id)
  ]);
  let row = rowRes.results?.[0] as EditRow | undefined;
  const event = eventRes.results?.[0] as EventRow | undefined;
  if (!row || !event) return {};
  const alert = alertPayload(event);

  // Claim and freeze. The claim requires the notes read above, so the broadcast carries exactly the
  // claimed row's notes; a correction arriving from now on opens a new pending row. A 'sending' row
  // is claimed again once its owner edit failed (claimed_at cleared) or its lease expired.
  // Writes to the owner's message are serialized per alert: no claim while another edit of the same
  // alert holds a live lease, so an older job's PATCH can't land after a newer one's. (A run stalled
  // past the lease is the known at-least-once limit: the next job may then overlap it.)
  const claimedAt = new Date().toISOString().slice(0, 23).replace("T", " ");
  const lease = `-${FANOUT_LEASE_MIN} minutes`;
  const [claim, , deliveries, reread, currentRes] = await db.batch<any>([
    db.prepare(
      `UPDATE alert_edits SET state = 'sending', claimed_at = ?, nudged_at = datetime('now')
       WHERE id = ? AND notes = ?
         AND ((state = 'pending' AND due_at <= datetime('now'))
              OR (state = 'sending' AND (claimed_at IS NULL OR claimed_at < datetime('now', ?))))
         AND NOT EXISTS (SELECT 1 FROM alert_edits o WHERE o.alert_id = alert_edits.alert_id AND o.id != alert_edits.id
                           AND o.state = 'sending' AND o.claimed_at >= datetime('now', ?))`
    ).bind(claimedAt, id, row.notes, lease, lease),
    ...editBroadcastStmts(db, id, row.alert_id, { alertId: row.alert_id, alert, title: event.title, notes: JSON.parse(row.notes) }, claimedAt),
    db.prepare("SELECT * FROM alert_edits WHERE id = ?").bind(id),
    // The alert as it is once claimed: what the owner's PATCH sends.
    db.prepare("SELECT source, title, url, content, summary, created_at FROM events WHERE id = ?").bind(row.alert_id)
  ]);
  row = reread.results?.[0] as EditRow | undefined;
  if (!row) return {};
  if ((claim.meta?.changes ?? 0) === 0) {
    // Not due yet: try again then. Due, or a retry whose claim was let go, but not claimed (another
    // edit of this alert holds its lease, or the notes changed just now): in a minute, not counted as
    // a failure. Otherwise another run holds this row's claim (the delayed message and the sweeper's
    // together, or a retry racing the sweeper) and edits the owner's channel; only a claim's holder ever does.
    const due = Math.ceil((utcMs(row.due_at) - Date.now()) / 1000);
    if (row.state === "pending") return { retryAfterSec: due > 0 ? due : 60 };
    const free = row.state === "sending" && (!row.claimed_at || utcMs(row.claimed_at) < Date.now() - FANOUT_LEASE_MIN * 60_000);
    return free ? { retryAfterSec: 60 } : {};
  }
  if ((deliveries.meta?.changes ?? 0) > 0) await startFanout(env, [`edit:${id}`]);
  if (row.owner_state !== "pending") return {};

  const owner = ownerRes.results?.[0] as MessageRow | undefined;
  const finish = (ownerState: "sent" | "skipped") =>
    db.prepare("UPDATE alert_edits SET owner_state = ?, state = 'sent' WHERE id = ?").bind(ownerState, id).run();
  if (!owner) { await finish("skipped"); return {}; }
  const claimedEvent = currentRes.results?.[0] as EventRow | undefined;
  const sending = claimedEvent ? alertPayload(claimedEvent) : alert;
  try {
    await editDiscordMessage(env.DISCORD_WEBHOOK_URL, owner.message_id, sending);
    // A second line of defense: if the alert was corrected again while this request was in flight,
    // PATCH the current one once more.
    const current = await db.prepare("SELECT source, title, url, content, summary, created_at FROM events WHERE id = ?").bind(row.alert_id).first<EventRow>();
    const now = current && alertPayload(current);
    if (now && JSON.stringify(now) !== JSON.stringify(sending)) await editDiscordMessage(env.DISCORD_WEBHOOK_URL, owner.message_id, now);
    const guild = await ownerGuildId(env);
    const link = guild && owner.channel_id ? messageLink(guild, owner.channel_id, owner.message_id) : null;
    await postDiscord(env.DISCORD_WEBHOOK_URL, editNoticePayload(event.title, link, JSON.parse(row.notes)));
    await finish("sent");
    return {};
  } catch (err) {
    if (err instanceof DiscordError && err.messageGone) { await finish("skipped"); return {}; }
    // As processDeliver: nudged_at = now keeps the sweeper away while this retry is pending. The
    // claim is let go, so the retry claims it again (and nobody else can while it's held). A retry
    // repeats the edit (harmless) and the Edit message (at least once).
    const total = row.attempts + 1;
    await db.prepare(
      `UPDATE alert_edits SET attempts = ?, nudged_at = datetime('now'), claimed_at = NULL,
         owner_state = CASE WHEN ? >= ? THEN 'failed' ELSE owner_state END,
         state = CASE WHEN ? >= ? THEN 'failed' ELSE state END WHERE id = ? AND claimed_at = ?`
    ).bind(total, total, ALERT_MAX_ATTEMPTS, total, ALERT_MAX_ATTEMPTS, id, claimedAt).run();
    if (total >= ALERT_MAX_ATTEMPTS) { console.error(`Giving up on the owner's edit ${id}:`, errMessage(err)); return {}; }
    const backoff = Math.min(60 * 2 ** (attempts - 1), (NUDGE_AFTER_MIN - 5) * 60);
    const wait = err instanceof DiscordError && err.retryAfterSec ? Math.min(err.retryAfterSec, (NUDGE_AFTER_MIN - 5) * 60) : backoff;
    return { retryAfterSec: wait };
  }
}
