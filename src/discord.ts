/** Sending to Discord. Payload builders live in lib/discord.ts. */

import { DISCORD_API } from "./config";
import { fetchWithTimeout } from "./http";
import { clip } from "./lib/text";

export class DiscordError extends Error {
  /** status: the HTTP status Discord (or a proxy in front of it) answered with; code: Discord's JSON error code, if the body had one. */
  constructor(message: string, readonly retryAfterSec: number | null, readonly status: number, readonly code: number | null = null) { super(message); }
  /** A 4xx means Discord refused the message; after a 5xx or a 408 timeout it may still have been posted. */
  get refused(): boolean { return this.status >= 400 && this.status < 500 && this.status !== 408; }
  /** The webhook no longer exists (deleted in the channel's settings) or its token is no longer valid. */
  get gone(): boolean { return this.status === 401 || (this.status === 404 && this.code !== 10008); }
  /** The webhook is fine but this message was deleted. */
  get messageGone(): boolean { return this.status === 404 && this.code === 10008; }
}

/** The error for a non-2xx reply (a 429 with its wait is handled by the caller). */
async function httpError(res: Response): Promise<DiscordError> {
  const text = await res.text();
  let code: number | null = null;
  try { const c = JSON.parse(text)?.code; if (typeof c === "number") code = c; } catch { /* not JSON */ }
  return new DiscordError(`Discord HTTP ${res.status}: ${clip(text, 300)}`, null, res.status, code);
}

/** Sends one webhook request, waiting out short rate limits inline (up to `inlineRetries` times); longer ones throw with retryAfterSec. */
async function sendWebhook(url: string, init: RequestInit, inlineRetries: number): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchWithTimeout(url, init);
    if (res.ok) return res;

    if (res.status === 429) {
      let waitSec = Number(res.headers.get("Retry-After"));
      try {
        const j = (await res.json()) as any;
        if (typeof j?.retry_after === "number") waitSec = j.retry_after;
      } catch { /* header value is fine */ }
      if (!Number.isFinite(waitSec) || waitSec <= 0) waitSec = 1;
      if (waitSec <= 5 && attempt < inlineRetries) {
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }
      throw new DiscordError(`Discord rate limited for ${waitSec}s`, Math.ceil(waitSec), 429);
    }
    throw await httpError(res);
  }
}

const JSON_POST = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * Posts a webhook message. Waits out short rate limits inline (up to `inlineRetries` times); longer
 * ones throw with retryAfterSec. With `wait`, returns the message's id and channel, or null if
 * Discord took it but its reply had no id (the caller keeps the post as sent, without a record).
 */
export async function postDiscord(url: string, body: unknown, inlineRetries = 2, opts: { wait?: boolean } = {}): Promise<{ id: string; channelId: string } | null> {
  const target = new URL(url);
  if (opts.wait) target.searchParams.set("wait", "true");
  const res = await sendWebhook(target.toString(), JSON_POST("POST", body), inlineRetries);
  if (!opts.wait) return null;
  const msg = (await res.json().catch(() => null)) as any;
  return typeof msg?.id === "string" && /^\d+$/.test(msg.id) ? { id: msg.id, channelId: String(msg.channel_id ?? "") } : null;
}

/** Edits a message this webhook posted. No inline retries: the caller retries later. */
export async function editDiscordMessage(url: string, messageId: string, body: unknown): Promise<void> {
  const target = new URL(url);
  target.pathname += `/messages/${messageId}`;
  await sendWebhook(target.toString(), JSON_POST("PATCH", body), 0);
}

/** The guild and channel a webhook posts to (a GET with its own token). */
export async function getWebhookInfo(url: string): Promise<{ guildId: string | null; channelId: string | null }> {
  const res = await sendWebhook(url, { method: "GET" }, 0);
  const j = (await res.json().catch(() => null)) as any;
  return { guildId: j?.guild_id ?? null, channelId: j?.channel_id ?? null };
}

/** Deletes a webhook with its own token (no other credentials). True if it's gone now. */
export async function deleteWebhook(id: string, token: string): Promise<boolean> {
  const res = await fetchWithTimeout(`${DISCORD_API}/webhooks/${id}/${token}`, { method: "DELETE" });
  return res.ok || res.status === 404;
}

/**
 * Trades an OAuth code (scope webhook.incoming) for the webhook Discord created in the channel the
 * person chose. The access token that comes with it isn't needed and is dropped.
 */
export async function exchangeOAuthCode(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<unknown> {
  const res = await fetchWithTimeout(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }).toString()
  });
  if (!res.ok) throw new DiscordError(`Discord token exchange HTTP ${res.status}: ${clip(await res.text(), 200)}`, null, res.status);
  const json = (await res.json()) as any;
  return json?.webhook ?? null;
}
