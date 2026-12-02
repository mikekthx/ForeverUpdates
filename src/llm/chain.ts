/**
 * Model chain: Gemini main model (one batched call) → Gemini backup model (the same call) →
 * Workers AI (per item, free daily allowance). A model that reports a quota, rate limit or
 * overload is paused for a while (stored in D1), so the bot stops spending calls on it and goes
 * straight to the next one. No limits are hard-coded: it
 * adapts to whatever your AI Studio project and Cloudflare account actually allow.
 */

import {
  DIGEST_TLDR_TIMEOUT_MS, NUDGE_AFTER_MIN, GEMINI_BACKUP_MODEL, GEMINI_BATCH_CHARS, GEMINI_DEFAULT_MODEL, GEMINI_MODEL_SETTINGS, GEMINI_UNLISTED_MODEL_SETTINGS,
  LLM_PAUSE_DAILY_QUOTA_MIN, LLM_PAUSE_OVERLOAD_MIN, LLM_PAUSE_OVERLOAD_REPEAT_MIN, LLM_PAUSE_RATE_LIMIT_MIN,
  WORKERS_AI_DEFAULT_MODEL, WORKERS_AI_ITEM_CHARS
} from "../config";
import { bumpCounter, kvGetMany, kvSet } from "../db";
import type { Classification } from "../lib/classify";
import type { CorrectionInput, CorrectionVerdict } from "../lib/corrections";
import { focusEdit } from "../lib/diff";
import { clip } from "../lib/text";
import type { Env, ThinkingLevel } from "../types";
import { LlmError } from "./errors";
import { classifyWithGemini, judgeCorrectionWithGemini, summarizeThreadsWithGemini } from "./gemini";
import type { PromptItem } from "./prompt";
import { classifyWithWorkersAi } from "./workersAi";

export type Provider = "gemini" | "gemini-backup" | "workers-ai";

export interface GeminiModel { provider: "gemini" | "gemini-backup"; model: string; thinking: ThinkingLevel; timeoutMs: number }

/**
 * The Gemini models to try, in order, each with its own settings from GEMINI_MODEL_SETTINGS
 * (whatever its place in the order). Also used by /status and scripts/eval.
 */
export function geminiModels(env: Pick<Env, "GEMINI_MODEL" | "GEMINI_BACKUP_MODEL">): GeminiModel[] {
  const settings = (model: string) =>
    Object.hasOwn(GEMINI_MODEL_SETTINGS, model) ? GEMINI_MODEL_SETTINGS[model] : GEMINI_UNLISTED_MODEL_SETTINGS;
  const main = env.GEMINI_MODEL?.trim() || GEMINI_DEFAULT_MODEL;
  const backup = env.GEMINI_BACKUP_MODEL?.trim() || GEMINI_BACKUP_MODEL;
  const out: GeminiModel[] = [{ provider: "gemini", model: main, ...settings(main) }];
  if (backup !== main && backup.toLowerCase() !== "none") out.push({ provider: "gemini-backup", model: backup, ...settings(backup) });
  return out;
}

/** Pauses are per model, so a model keeps its pause when the order changes. */
export const geminiPauseKey = (model: string) => `pause:gemini:${model}`;
export interface ChainResult {
  results: Map<number, { cls: Classification; by: Provider }>;
  /** Items Gemini wasn't asked about only because the batch was full; retry them for Gemini. */
  overflow: Set<number>;
  /** Items held for Gemini, briefly unavailable (503s, rate limits): retry after retryAfterSec. */
  waiting: Set<number>;
  retryAfterSec: number;
  errors: string[];
}

/** How long to stop calling a model after this error (0 = don't pause). Also used by scripts/eval. */
export function pauseMinutes(err: unknown): number {
  if (!(err instanceof LlmError)) return 0;
  return err.kind === "daily-quota" ? LLM_PAUSE_DAILY_QUOTA_MIN
    : err.kind === "rate-limit" ? LLM_PAUSE_RATE_LIMIT_MIN
    : err.kind === "overloaded" ? LLM_PAUSE_OVERLOAD_MIN
    : 0;
}

/**
 * Pauses a Gemini model after a failed call; returns when it can be called again (ms), 0 if not paused.
 * Overloaded again just after a pause (prevUntil, ms or NaN) is a longer outage, so the longer pause
 * (fewer failed calls using quota). 0 minutes: not a passing condition (a bad request, say).
 */
async function pauseModel(db: D1Database, model: string, err: unknown, prevUntil: number): Promise<number> {
  const again = err instanceof LlmError && err.kind === "overloaded" && Date.now() - prevUntil < 15 * 60_000;
  const min = again ? LLM_PAUSE_OVERLOAD_REPEAT_MIN : pauseMinutes(err);
  if (min <= 0) return 0;
  const until = Date.now() + min * 60_000;
  await kvSet(db, geminiPauseKey(model), new Date(until).toISOString());
  return until;
}

async function pause(db: D1Database, key: string, err: unknown): Promise<void> {
  const min = pauseMinutes(err);
  if (min > 0) await kvSet(db, key, new Date(Date.now() + min * 60_000).toISOString());
}

/**
 * The digest's thread TL;DRs, by thread index, from the main Gemini model only, kept under
 * DIGEST_TLDR_TIMEOUT_MS. It's optional polish, so it never takes the backup's (smaller) quota from
 * alerts, never pauses a model (a short digest timeout isn't an outage), and never throws: a thread
 * without a TL;DR is shown post by post instead.
 */
export async function summarizeThreads(env: Env, threads: { title: string; posts: string[] }[]): Promise<Map<number, string>> {
  if (!threads.length || !env.GEMINI_API_KEY) return new Map();
  const { provider, model, timeoutMs, thinking } = geminiModels(env)[0];
  try {
    const until = (await kvGetMany(env.DB, [geminiPauseKey(model)])).get(geminiPauseKey(model))?.value;
    if (until && Date.parse(until) > Date.now()) return new Map();
    const got = await summarizeThreadsWithGemini(threads, env.GEMINI_API_KEY, model, Math.min(timeoutMs, DIGEST_TLDR_TIMEOUT_MS), thinking);
    await bumpCounter(env.DB, `calls:${provider}`).catch(() => {});
    return got;
  } catch (err) {
    console.warn(`Digest thread TL;DRs from ${model} failed:`, err instanceof Error ? err.message : String(err));
    await bumpCounter(env.DB, `failed:${model}`).catch(() => {});
    return new Map();
  }
}

/**
 * `waitUntil[i]` (Unix ms): until when item i may wait for Gemini. When every Gemini model is
 * unavailable but one is back by then (a 503 spike or rate limit, not a daily quota), the item is
 * held for it instead of going to Workers AI, whose triage is weaker.
 */
export async function classifyItems(env: Env, items: PromptItem[], waitUntil: number[] = []): Promise<ChainResult> {
  const results: ChainResult["results"] = new Map();
  const overflow = new Set<number>();
  const waiting = new Set<number>();
  const errors: string[] = [];
  let geminiAnswered = false;
  let geminiBackAt = Infinity; // the earliest a Gemini model can be called again, if none answered
  const models = geminiModels(env);
  const kv = await kvGetMany(env.DB, [...models.map(m => geminiPauseKey(m.model)), "pause:workers-ai"]);
  const paused = (key: string) => {
    const until = kv.get(key)?.value;
    return !!until && Date.parse(until) > Date.now();
  };

  // 1. Gemini: as many items as fit in one request, to the main model, then (if it fails) the
  //    same request to the backup model, or just the items its answer left out.
  if (env.GEMINI_API_KEY) {
    const take: number[] = [];
    let chars = 0;
    const size = (it: PromptItem) => it.content.length + (it.context ?? []).reduce((n, p) => n + p.length, 0);
    items.forEach((it, i) => {
      if (take.length === 0 || chars + size(it) <= GEMINI_BATCH_CHARS) { take.push(i); chars += size(it); }
    });
    // Items the last answer left out go to the next model (a partial answer isn't a failure).
    let unanswered = take;
    for (const { provider, model, timeoutMs, thinking } of models) {
      if (!unanswered.length) break;
      if (paused(geminiPauseKey(model))) {
        geminiBackAt = Math.min(geminiBackAt, Date.parse(kv.get(geminiPauseKey(model))!.value));
        continue;
      }
      try {
        const asked = unanswered;
        const got = await classifyWithGemini(asked.map(i => items[i]), env.GEMINI_API_KEY, model, timeoutMs, thinking);
        got.forEach((cls, j) => results.set(asked[j], { cls, by: provider }));
        await bumpCounter(env.DB, `calls:${provider}`);
        // Gemini is working: items left out only for size wait for its next batch rather than
        // going to the fallback model with a much shorter excerpt.
        if (!geminiAnswered) items.forEach((_, i) => { if (!take.includes(i)) overflow.add(i); });
        geminiAnswered = true;
        unanswered = asked.filter(i => !results.has(i));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        // Failed calls count against the daily quota too (503s included), so count them.
        await bumpCounter(env.DB, `failed:${model}`);
        const backAt = await pauseModel(env.DB, model, err, Date.parse(kv.get(geminiPauseKey(model))?.value ?? ""));
        if (backAt) geminiBackAt = Math.min(geminiBackAt, backAt);
      }
    }
    if (!geminiAnswered) items.forEach((_, i) => { if (geminiBackAt <= (waitUntil[i] ?? 0)) waiting.add(i); });
  }
  const retryAfterSec = waiting.size ? Math.max(10, Math.ceil((geminiBackAt - Date.now()) / 1000) + 5) : 0;

  // 2. Workers AI for anything left (shorter excerpt per item; free allowance is per day).
  const left = items.map((_, i) => i).filter(i => !results.has(i) && !overflow.has(i) && !waiting.has(i));
  if (left.length && env.AI && !paused("pause:workers-ai")) {
    const model = env.WORKERS_AI_MODEL?.trim() || WORKERS_AI_DEFAULT_MODEL;
    for (const i of left) {
      try {
        // The excerpt alone: no thread context, so the request stays within WORKERS_AI_ITEM_CHARS.
        const cls = await classifyWithWorkersAi(env.AI, model, { ...items[i], content: clip(focusEdit(items[i].content, WORKERS_AI_ITEM_CHARS), WORKERS_AI_ITEM_CHARS), context: undefined });
        results.set(i, { cls, by: "workers-ai" });
        await bumpCounter(env.DB, "calls:workers-ai");
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        await pause(env.DB, "pause:workers-ai", err);
        if (pauseMinutes(err) > 0) break; // quota/rate limit: don't keep trying this run
      }
    }
  }
  return { results, overflow, waiting, retryAfterSec, errors };
}

/**
 * Sorts a changed post's lines with the Gemini models in order, pausing them like classifyItems does.
 * No answer: retry after the earliest pause ends (300 s when none is known); badAnswer when every model tried gave a bad answer.
 */
export async function judgeCorrection(env: Env, input: CorrectionInput):
  Promise<{ verdict: CorrectionVerdict; by: "gemini" | "gemini-backup" } | { retryAfterSec: number; badAnswer: boolean }> {
  if (!env.GEMINI_API_KEY) return { retryAfterSec: 300, badAnswer: true };
  const models = geminiModels(env);
  const kv = await kvGetMany(env.DB, models.map(m => geminiPauseKey(m.model)));
  let backAt = Infinity, tried = 0, bad = 0;
  for (const { provider, model, timeoutMs, thinking } of models) {
    const until = Date.parse(kv.get(geminiPauseKey(model))?.value ?? "");
    if (until > Date.now()) { backAt = Math.min(backAt, until); continue; }
    tried++;
    try {
      const verdict = await judgeCorrectionWithGemini(input, env.GEMINI_API_KEY, model, timeoutMs, thinking);
      await bumpCounter(env.DB, `calls:${provider}`);
      return { verdict, by: provider };
    } catch (err) {
      await bumpCounter(env.DB, `failed:${model}`);
      if (err instanceof LlmError && err.kind === "other") bad++;
      const pausedUntil = await pauseModel(env.DB, model, err, until);
      if (pausedUntil) backAt = Math.min(backAt, pausedUntil);
    }
  }
  const retryAfterSec = backAt === Infinity ? 300
    : Math.min((NUDGE_AFTER_MIN - 5) * 60, Math.max(60, Math.ceil((backAt - Date.now()) / 1000) + 5));
  return { retryAfterSec, badAnswer: tried > 0 && bad === tried };
}
