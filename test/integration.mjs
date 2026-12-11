// End-to-end tests in the real Workers runtime (Miniflare + local D1).
// Blizzard, Gemini and Discord are mocked at the network layer; the two queues and Workers AI are
// fake bindings that record messages, so this harness can deliver them deterministically.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const HOUR = 3_600_000;
const iso = msAgo => new Date(Date.now() - msAgo).toISOString();

// ───────────── Mock world ─────────────
const world = {
  usTracker: [], euTracker: [],
  // Search results always include a beta-forum post (filtered out), so the sources are never "empty".
  usSearch: { posts: [{ id: 1, created_at: new Date().toISOString(), username: "Kaivax", blurb: "beta", post_number: 1, topic_id: 1 }], topics: [{ id: 1, title: "Beta", slug: "b", category_id: 349 }] },
  euSearch: { posts: [{ id: 1, created_at: new Date().toISOString(), username: "Linxy", blurb: "beta", post_number: 1, topic_id: 1 }], topics: [{ id: 1, title: "Beta", slug: "b", category_id: 999 }] },
  newsHtml: "<html><body></body></html>", articles: {}, posts: {},
  articleFail: {}, postFail: {}, fetches: {},
  geminiMode: "ok", // ok | daily | rate | error | overloaded | dropLast (every Gemini model)
  geminiModelMode: {}, // model id → mode, overrides geminiMode for that model
  geminiModels: [],    // model id of each Gemini call
  // Eval, 2026-10-28: Flash-Lite needs "high" thinking to match Flash; the Flash backup uses "low".
  expectedThinking: { "gemini-3.5-flash-lite": "high", "gemini-3.6-flash": "low" },
  discordFailNext: 0, discordFailStatus: 500, discordDropReplyNext: 0, discord: [], geminiCalls: [],
  // Other servers' webhooks: the id each message went to (parallel to discord), OAuth codes, deletes.
  discordTo: [], oauthCodes: {}, oauthExchanges: 0, deletedWebhooks: [], goneWebhooks: new Set(), webhookFail: {},
  webhook429: {}, msgSeq: 0, discordSent: [], discordEdits: [], deletedMessages: new Set(), onWebhookPost: null, // onWebhookPost(id, method): runs while a post is in flight, before Discord answers
  heldEdits: [], // delayed "edit" work messages, held until releaseHeldEdits()
  correctionJudge: null // input => the correction verdict Gemini returns (default: defaultCorrectionJudge)
};

const siteJson = region => ({
  categories: region === "us"
    ? [
        { id: 2, slug: "general-discussion", name: "General Discussion", parent_category_id: null },
        { id: 347, slug: "wow-forever", name: "WoW: Forever", parent_category_id: null },
        { id: 348, slug: "wow-forever-general-discussion", name: "WoW: Forever General Discussion", parent_category_id: 347 },
        { id: 349, slug: "wow-forever-beta-discussion", name: "WoW: Forever Beta Discussion", parent_category_id: 347 }
      ]
    : [
        { id: 359, slug: "wow-forever", name: "WoW: Forever", parent_category_id: null },
        { id: 360, slug: "wow-forever-general-discussion", name: "WoW: Forever General Discussion", parent_category_id: 359 }
      ]
});
const jsonRes = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const count = k => { world.fetches[k] = (world.fetches[k] ?? 0) + 1; };

/** Mock classifier shared by "Gemini" and "Workers AI": relevance/criticality from keywords. */
function judge(title, content, verified) {
  const lines = content.split("\n");
  const isEdit = content.includes("[NEW]");
  const judged = isEdit ? lines.flatMap((l, i) => (l.startsWith("[NEW]") ? [lines[i - 1] ?? "", l] : [])).join(" ") : `${title} ${content}`;
  const relevant = verified || /forever/i.test(judged);
  const critical = relevant && /queue|offline|emergency|realm/i.test(isEdit ? lines.filter(l => l.startsWith("[NEW]")).join(" ") : `${title} ${content}`);
  return {
    is_forever_relevant: relevant, is_critical: critical,
    category: critical ? "Server Status" : "Developer Blue Post",
    summary: `Summary of: ${title}`.slice(0, 200), urgency_rationale: critical ? "Outage/queue" : "Routine"
  };
}

/** The correction prompt read back: removed/added lines, the new title, and each alert's shown text. */
function correctionInput(prompt) {
  const lines = tag => [...(prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n?</${tag}>`))?.[1] ?? "").matchAll(/<line idx="\d+"[^>]*>(.*)<\/line>/g)].map(m => m[1]);
  return {
    newTitle: prompt.match(/<new_title>(.*)<\/new_title>/)?.[1] ?? null,
    removed: lines("removed"), added: lines("added"),
    alerts: [...prompt.matchAll(/<alert ref="(\d+)">\n[\s\S]*?<shown>\n([\s\S]*?)\n<\/shown>/g)].map(([, ref, shown]) => ({ ref: Number(ref), shown }))
  };
}
/** Mock correction judge: a removed and an added line equal but for their digits are a correction. */
function defaultCorrectionJudge({ newTitle, removed, added, alerts }) {
  const corrected = [], usedAdded = new Set();
  removed.forEach((r, from) => {
    const to = added.findIndex((a, i) => !usedAdded.has(i) && a.replace(/\d/g, "") === r.replace(/\d/g, ""));
    if (to >= 0) { usedAdded.add(to); corrected.push({ from, to }); }
  });
  const date = newTitle?.match(/[A-Z][a-z]+ \d{1,2}, \d{4}/)?.[0];
  const first = corrected[0];
  return {
    corrected,
    deleted: removed.map((_, i) => i).filter(i => !corrected.some(c => c.from === i)),
    new_notes: added.map((_, i) => i).filter(i => !usedAdded.has(i)),
    ignored: [],
    title_is_correction: !!date && !!alerts[0]?.shown.includes(date),
    alerts: alerts.map(a => ({ ref: a.ref, summary: "Corrected summary", edit_note: first ? `${removed[first.from]} → ${added[first.to]}` : "" }))
  };
}

async function outbound(request) {
  const url = new URL(request.url);
  const host = url.hostname;
  if (host.endsWith("forums.blizzard.com")) {
    const region = host.startsWith("us") ? "us" : "eu";
    if (url.pathname.endsWith("/site.json")) return jsonRes(siteJson(region));
    if (url.pathname.endsWith("/groups/blizzard-tracker/posts.json")) return jsonRes(region === "us" ? world.usTracker : world.euTracker);
    if (url.pathname.endsWith("/search.json")) {
      assert.match(url.searchParams.get("q"), /group:blizzard-tracker #wow-forever order:latest/);
      return jsonRes(region === "us" ? world.usSearch : world.euSearch);
    }
    const m = url.pathname.match(/\/posts\/(\d+)\.json$/);
    if (m) {
      const key = `${region}:${m[1]}`;
      count(`post:${key}`);
      if (world.postFail[key] > 0) { world.postFail[key]--; return jsonRes({ error: "unavailable" }, 503); }
      const p = world.posts[key];
      return p ? jsonRes(p) : jsonRes({ error: "nf" }, 404);
    }
    return new Response("nf", { status: 404 });
  }
  if (host === "news.blizzard.com") {
    if (url.pathname === "/en-us/feed/world-of-warcraft") return new Response(world.newsHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
    const m = url.pathname.match(/\/article\/(\d+)/);
    if (m) {
      count(`news:${m[1]}`);
      if (world.articleFail[m[1]] > 0) { world.articleFail[m[1]]--; return new Response("unavailable", { status: 503 }); }
      if (world.articles[m[1]]) return new Response(world.articles[m[1]], { headers: { "content-type": "text/html" } });
    }
    return new Response("nf", { status: 404 });
  }
  if (host === "generativelanguage.googleapis.com") {
    const body = await request.json();
    assert.equal(request.headers.get("x-goog-api-key"), "test-gemini-key");
    assert.equal(body.generationConfig.temperature, undefined, "temperature must not be sent");
    const prompt = body.contents[0].parts[0].text;
    const model = url.pathname.match(/models\/([^:]+):/)[1];
    world.geminiCalls.push(prompt);
    world.geminiModels.push(model);
    assert.ok(model in world.expectedThinking, `unexpected Gemini model ${model}`);
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, world.expectedThinking[model], `thinking level for ${model}`);
    const mode = world.geminiModelMode[model] ?? world.geminiMode;
    if (mode === "overloaded") return jsonRes({ error: { code: 503, message: "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", status: "UNAVAILABLE" } }, 503);
    if (mode === "daily") return jsonRes({ error: { code: 429, message: "Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel" } }, 429);
    if (mode === "rate") return jsonRes({ error: { code: 429, message: "Quota exceeded for metric: GenerateRequestsPerMinutePerProjectPerModel" } }, 429);
    if (mode === "error") return jsonRes({ error: { code: 500, message: "internal" } }, 500);
    if (prompt.startsWith("Judge these changes.")) { // a post's changes to judge as corrections
      const input = correctionInput(prompt);
      const verdict = world.correctionJudge ? await world.correctionJudge(input) : defaultCorrectionJudge(input);
      return jsonRes({ candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] }, finishReason: "STOP" }] });
    }
    if (prompt.startsWith("Write one TL;DR")) { // the digest's thread TL;DRs
      const threads = [...prompt.matchAll(/<thread ref="(\d+)">\n<title>([^<]*)<\/title>\n([\s\S]*?)\n<\/thread>/g)];
      const results = threads.map(([, ref, title, posts]) => ({ ref, summary: `${title}: ${posts.split("<post>").length - 1} posts summed up.` }));
      return jsonRes({ candidates: [{ content: { parts: [{ text: JSON.stringify({ results }) }] }, finishReason: "STOP" }] });
    }
    const items = [...prompt.matchAll(/<item ref="(\d+)"[^>]*forum_verified="(true|false)"[^>]*>\n<title>([^<]*)<\/title>\n<content>\n([\s\S]*?)\n<\/content>/g)];
    const results = items.map(([, ref, verified, title, content]) => ({ ref, ...judge(title, content, verified === "true") }));
    if (mode === "dropLast") results.pop(); // a valid answer that leaves an item out
    return jsonRes({ candidates: [{ content: { parts: [{ text: JSON.stringify({ results }) }] }, finishReason: "STOP" }] });
  }
  if (host === "discord.com") {
    if (url.pathname === "/api/v10/oauth2/token") {
      world.oauthExchanges++;
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), `Basic ${btoa("test-client-id:test-client-secret")}`);
      const form = new URLSearchParams(await request.text());
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("redirect_uri"), "http://localhost/discord/callback");
      const webhook = world.oauthCodes[form.get("code")];
      delete world.oauthCodes[form.get("code")]; // a code works once
      return webhook ? jsonRes({ access_token: "at", token_type: "Bearer", scope: "webhook.incoming", webhook }) : jsonRes({ error: "invalid_grant" }, 400);
    }
    const del = url.pathname.match(/^\/api\/v10\/webhooks\/(\d+)\/([\w-]+)$/);
    if (del && request.method === "DELETE") { world.deletedWebhooks.push(del[1]); return new Response(null, { status: 204 }); }
    const hookId = url.pathname.match(/^\/api\/webhooks\/(\d+)\//)?.[1];
    const isGet = request.method === "GET";
    const body = isGet ? null : await request.json();
    if (world.goneWebhooks.has(hookId)) return jsonRes({ message: "Unknown Webhook", code: 10015 }, 404);
    if (world.webhookFail[hookId] > 0) { world.webhookFail[hookId]--; return new Response("bad gateway", { status: 502 }); }
    if (world.webhook429[hookId] > 0) { world.webhook429[hookId]--; return jsonRes({ message: "You are being rate limited.", retry_after: 2, global: false }, 429); }
    if (world.onWebhookPost) await world.onWebhookPost(hookId, request.method);
    if (world.discordFailNext > 0) { world.discordFailNext--; return new Response("boom", { status: world.discordFailStatus }); }
    if (isGet) return jsonRes({ guild_id: `9000${hookId}`, channel_id: `${hookId}00` });
    if (request.method === "PATCH") {
      const mid = url.pathname.match(/\/messages\/(\d+)$/)?.[1];
      if (world.deletedMessages.has(mid)) return jsonRes({ code: 10008, message: "Unknown Message" }, 404);
      world.discordEdits.push({ hookId, mid, body });
      return jsonRes({ id: mid });
    }
    world.discord.push(body);
    world.discordTo.push(hookId);
    // Discord took the message, but no answer arrives before the bot's 10 s timeout.
    if (world.discordDropReplyNext > 0) { world.discordDropReplyNext--; await new Promise(r => setTimeout(r, 11_000)); }
    if (url.searchParams.get("wait") === "true") {
      const id = String(++world.msgSeq + 1_000_000);
      world.discordSent.push({ hookId, id, body });
      return jsonRes({ id, channel_id: `${hookId}00` });
    }
    return new Response(null, { status: 204 });
  }
  throw new Error(`Unexpected outbound fetch: ${request.url}`);
}

// Fake bindings: queues record messages; "AI" classifies with the same keyword judge.
const FAKES = `
import { WorkerEntrypoint } from "cloudflare:workers";
const store = { work: [], classify: [], aiCalls: 0, aiMode: "ok", failSend: 0 };
${judge.toString()}
class Q extends WorkerEntrypoint {
  async send(body, opts) {
    if (this.name === "classify" && store.failSend > 0) { store.failSend--; throw new Error("queue unavailable"); }
    store[this.name].push({ body, delaySeconds: opts?.delaySeconds });
  }
  async sendBatch(msgs) { for (const m of msgs) store[this.name].push({ body: m.body, delaySeconds: m.delaySeconds }); }
}
export class WorkQueue extends Q { get name() { return "work"; } }
export class ClassifyQueue extends Q { get name() { return "classify"; } }
export class AI extends WorkerEntrypoint {
  async run(model, inputs) {
    store.aiCalls++;
    if (store.aiMode === "quota") throw new Error("4006: you have used up your daily free allocation of 10,000 neurons");
    const text = inputs.messages[1].content;
    const m = text.match(/forum_verified="(true|false)"[^>]*>\\n<title>([^<]*)<\\/title>\\n<content>\\n([\\s\\S]*?)\\n<\\/content>/);
    return { response: judge(m[2], m[3], m[1] === "true") };
  }
}
export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/drain") return Response.json({ work: store.work.splice(0), classify: store.classify.splice(0) });
    if (u.pathname === "/failsend") { store.failSend = Number(u.searchParams.get("n") ?? 1); return new Response("ok"); }
    if (u.pathname === "/ai") { if (u.searchParams.get("mode")) store.aiMode = u.searchParams.get("mode"); return Response.json({ calls: store.aiCalls, mode: store.aiMode }); }
    return new Response("fakes");
  }
};`;

// ───────────── Fixtures ─────────────
let nextPostId = 1000;
function forumPost({ region, categoryId, title, text, author = "Kaivax", ageMs = 10 * 60_000, topicId = 5000, postNumber = 1 }) {
  const id = nextPostId++;
  world.posts[`${region}:${id}`] = { id, cooked: text.split("\n").map(l => `<p>${l}</p>`).join(""), username: author };
  return {
    id, created_at: iso(ageMs), category_id: categoryId, topic_id: topicId, topic_slug: "t", post_number: postNumber,
    title, excerpt: text.slice(0, 40) + "&hellip;", username: author, url: `/en/wow/t/t/${topicId}/${postNumber}`
  };
}
const newsCard = (id, title, desc) => `<a href="/en-us/article/${id}/x"><h3>${title}</h3><span>World of Warcraft</span><p>${desc}</p><span>News</span></a>`;
const articlePage = (paras, related = "Related: Skyborne story") =>
  `<html><body><nav>Menu</nav><article><h1>Article</h1>${paras.map(p => `<p>${p}</p>`).join("")}</article><aside><article><h3>${related}</h3></article></aside></body></html>`;

// ───────────── Harness ─────────────
const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [
    {
      name: "triage",
      modules: true,
      scriptPath: "test/.build/worker.mjs",
      compatibilityDate: "2026-10-01",
      d1Databases: { DB: "test-db" },
      bindings: { GEMINI_API_KEY: "test-gemini-key", DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc", ADMIN_TOKEN: "secret-token",
        DISCORD_CLIENT_ID: "test-client-id", DISCORD_CLIENT_SECRET: "test-client-secret",
        // EU is off by default; these scenarios use it to test US/EU crosspost collapsing.
        FORUM_REGIONS: "us,eu" },
      serviceBindings: {
        WORK: { name: "fakes", entrypoint: "WorkQueue" },
        CLASSIFY: { name: "fakes", entrypoint: "ClassifyQueue" },
        AI: { name: "fakes", entrypoint: "AI" }
      },
      outboundService: outbound
    },
    { name: "fakes", modules: true, script: FAKES, compatibilityDate: "2026-10-01" }
  ]
}));

const db = await mf.getD1Database("DB", "triage");
for (const stmt of readFileSync("schema.sql", "utf8").replace(/--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
  await db.prepare(stmt).run();
}
const worker = await mf.getWorker("triage");
const fakes = await mf.getWorker("fakes");
const today = new Date().toISOString().slice(0, 10);
const at = hhmm => new Date(`${today}T${hhmm}:00Z`);
// The digest is due at 17:00 Pacific and named by its Pacific date: pt("17:00") is that time today.
const digestToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
const ptTime = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const pt = hhmm => [7, 8].map(h => new Date(Date.parse(`${digestToday}T${hhmm}:00Z`) + h * 3600e3)).find(d => ptTime.format(d) === hhmm);
const poll = async (hhmm = "12:00") => {
  try { return await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: hhmm instanceof Date ? hhmm : at(hhmm) }); }
  catch (err) { return { outcome: "exception", err }; }
};
const ai = async (mode) => (await fakes.fetch(`http://fakes/ai${mode ? `?mode=${mode}` : ""}`)).json();
const call = async (path, token = "secret-token") => {
  const res = await mf.dispatchFetch(`http://localhost${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
};

/** Delivers queued messages until both queues are empty. Retried messages are re-delivered (attempts+1)
 *  only if `retries` is true; otherwise they're returned so a test can inspect or re-deliver them. */
let msgSeq = 0;
const parked = [];
const heldClassify = []; // classify messages held back by settle({ classify: false })
const injected = [];      // work messages the test queues itself (queueWork, releaseHeldEdits)
const queueWork = body => injected.push({ body });
const releaseHeldEdits = () => injected.push(...world.heldEdits.splice(0));
async function settle({ retries = true, maxRounds = 30, classify: runClassify = true } = {}) {
  const stats = { work: 0, classify: 0, retried: 0 };
  for (let round = 0; round < maxRounds; round++) {
    const drained = await (await fakes.fetch("http://fakes/drain")).json();
    const classify = drained.classify;
    // A delayed edit waits out its window: held until the test releases it.
    const work = [...injected.splice(0), ...drained.work.filter(m => m.body.t === "edit" && m.delaySeconds > 0 ? !world.heldEdits.push(m) : true)];
    if (!runClassify) heldClassify.push(...classify.splice(0));
    else classify.push(...heldClassify.splice(0));
    const pending = [
      ...work.map(m => ({ q: "forever-updates-work", body: m.body, attempts: 1 })),
      ...classify.map(m => ({ q: "forever-updates-classify", body: m.body, attempts: 1 })),
      ...(retries ? parked.splice(0) : [])
    ];
    if (!pending.length) return stats;
    const deliver = async (q, msgs) => {
      const batch = msgs.map(m => ({ id: `m${++msgSeq}`, timestamp: new Date(), body: m.body, attempts: m.attempts }));
      const r = await worker.queue(q, batch);
      assert.equal(r.outcome, "ok", `queue handler outcome ${r.outcome}`);
      const retryIds = new Set((r.retryMessages ?? []).map(x => x.msgId));
      if (r.retryBatch?.retry) batch.forEach(b => retryIds.add(b.id));
      batch.forEach((b, i) => { if (retryIds.has(b.id)) { parked.push({ q, body: msgs[i].body, attempts: msgs[i].attempts + 1 }); stats.retried++; } });
    };
    for (const m of pending.filter(p => p.q === "forever-updates-work")) { await deliver(m.q, [m]); stats.work++; }
    const cls = pending.filter(p => p.q === "forever-updates-classify");
    for (let i = 0; i < cls.length; i += 10) { await deliver("forever-updates-classify", cls.slice(i, i + 10)); stats.classify += Math.min(10, cls.length - i); }
  }
  return stats;
}
const events = async (where = "1=1") => (await db.prepare(`SELECT * FROM events WHERE ${where} ORDER BY created_at, id`).all()).results;
const doc = async key => db.prepare("SELECT * FROM documents WHERE key = ?").bind(key).first();
const alerts = () => world.discord.filter(m => m.embeds?.[0]?.author?.name?.startsWith("Urgent · "));
const makeDue = (where = "watch_tier > 0") => db.prepare(`UPDATE documents SET checked_at = datetime('now', '-3 hours') WHERE ${where}`).run();
let passed = 0; const ok = s => { passed++; console.log("  ✓", s); };

try {
  // 0. Auth
  assert.equal((await call("/status", null)).status, 401);
  assert.equal((await call("/status", "wrong")).status, 401);
  assert.equal((await call("/")).status, 200);
  ok("admin routes reject missing/wrong token");

  // 0b. (audit #1) A first run whose news page shows no articles (bot check, outage) doesn't count
  //     as seeded: scenario 1 below then seeds instead of alerting on the whole news listing.
  await poll(); await settle();
  assert.equal(await db.prepare("SELECT 1 FROM kv WHERE key LIKE 'seeded%'").first(), null);
  ok("a first run with an empty news page doesn't mark the bot seeded");

  // 1. First run seeds: nothing alerts, no model calls; only watch-worthy items get a baseline fetch.
  const oldKi = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Known Issues", text: "We are tracking the following issues.\nSome quest givers are missing.", topicId: 4000 });
  const oldChat = forumPost({ region: "us", categoryId: 348, title: "Skyborne feedback", text: "Thanks everyone!", topicId: 4001 });
  world.usTracker = [oldKi, oldChat];
  world.newsHtml = newsCard(1, "WoW: Forever Raid Overview", "Barrow Deeps, Hyjal Summit") +
    newsCard(7, "Hotfixes: October 28, 2026", "Hotfixes for all versions");
  world.articles["7"] = articlePage(["October 28, 2026", "WoW: Forever", "Fixed an issue with Skyborne gliding."]);
  world.articleFail["7"] = 4; // Blizzard's site is down for the whole first retry cycle
  await poll();
  let s = await settle();
  assert.equal(world.fetches["news:1"], undefined, "non-watched items are not fetched while seeding");
  assert.equal(world.discord.length, 0);
  assert.equal(world.geminiCalls.length, 0);
  assert.equal((await events()).length, 0);
  assert.equal((await doc(`post:us:${oldKi.id}`)).status, "ok");
  assert.ok((await doc(`post:us:${oldKi.id}`)).body.includes("quest givers"));
  assert.equal((await doc(`post:us:${oldChat.id}`)).status, "seeded");
  const h7 = await doc("news:7");
  assert.deepEqual([h7.status, h7.watch_tier, h7.fetch_attempts], ["seeded", 3, 4], "failed baseline keeps watching (v4 review #3)");
  ok("first run seeds: no events or alerts; watch-worthy threads get a baseline; a failed baseline isn't abandoned");

  // 2. Launch batch
  const usCritical = forumPost({ region: "us", categoryId: 348, title: "Login queues on launch", text: "We are aware of long login queues and are adding capacity.", topicId: 6001, postNumber: 4 });
  const euCrosspost = forumPost({ region: "eu", categoryId: 360, title: "Login queues on launch", text: "We are aware of long login queues and are adding capacity.", author: "Linxy", topicId: 7001, postNumber: 2 });
  const usRoutine = forumPost({ region: "us", categoryId: 348, title: "Thanks for the feedback on Skyborne", text: "Appreciate the thoughtful posts!", author: "Aggrend", topicId: 6002, postNumber: 7 });
  const retail = forumPost({ region: "us", categoryId: 2, title: "Midnight tuning", text: "Retail changes" });
  world.usTracker = [...world.usTracker, usCritical, usRoutine, retail];
  world.euTracker = [euCrosspost];
  world.usSearch = {
    posts: [
      ...world.usSearch.posts,
      { id: 9999, created_at: iso(5 * 60_000), username: "Kaivax", blurb: "Beta wrap-up", post_number: 1, topic_id: 8001 },
      { id: 9998, created_at: iso(72 * HOUR), username: "Kaivax", blurb: "Old news", post_number: 1, topic_id: 8002 }
    ],
    topics: [...world.usSearch.topics, { id: 8001, title: "Beta is over", slug: "b", category_id: 349 }, { id: 8002, title: "Ancient", slug: "a", category_id: 348 }]
  };
  world.newsHtml +=
    newsCard(2, "Hotfixes: November 4, 2026", "Midnight, Classic Era and Hardcore") +
    newsCard(3, "Skyborne cinematic premieres", "A new short story for WoW: Forever fans") +
    newsCard(4, "Get 50% off transmogs", "Store sale") +
    newsCard(6, "BCCA: The Gods of Zul'Aman Now Live", "Burning Crusade Classic Anniversary");
  world.articles["2"] = articlePage(["November 4, 2026", "World of Warcraft: Midnight", "Fixed an issue with Delves for Midnight players only."]);
  world.articles["3"] = articlePage(["Watch the new WoW: Forever Skyborne story now, starring Cormack the fallen crusader."]);

  // An earlier Blue Post in the critical post's thread (6001, linked without a slug): its reply is
  // classified with it as context. A crosspost copy and another topic's post aren't.
  // That post's teaser (classified first) and its recovered full text are one post: the full one.
  await db.batch([
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, created_at)
      VALUES ('ctx-0', 'post:us:ctx1', 'new', 'Blue Post (US)', 'Login queues on launch', 'https://us.forums.blizzard.com/en/wow/t/6001/2', 'Kaivax', 'Teaser.', 'done', datetime('now', '-2 hours'))`),
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, created_at)
      VALUES ('ctx-1', 'post:us:ctx1', 'new', 'Blue Post (US)', 'Login queues on launch', 'https://us.forums.blizzard.com/en/wow/t/6001/2', 'Kaivax', 'Earlier: queues are caused by the realm cap.', 'done', datetime('now', '-1 hour'))`),
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, created_at)
      VALUES ('ctx-2', 'post:us:ctx2', 'new', 'Blue Post (US)', 'x', 'https://us.forums.blizzard.com/en/wow/t/x/6001/3', 'Kaivax', 'A crosspost copy.', 'duplicate', datetime('now', '-1 hour'))`),
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, created_at)
      VALUES ('ctx-3', 'post:us:ctx3', 'new', 'Blue Post (US)', 'x', 'https://us.forums.blizzard.com/en/wow/t/x/16001/1', 'Kaivax', 'Another topic.', 'done', datetime('now', '-1 hour'))`)
  ]);
  await poll();
  s = await settle();
  assert.equal(world.geminiCalls.length, 1, "one batched Gemini call");
  const prompt = world.geminiCalls[0];
  assert.equal((prompt.match(/<thread_context>/g) ?? []).length, 1, "only the reply gets thread context");
  assert.ok(prompt.includes("<thread_context>\n<post>\nEarlier: queues are caused by the realm cap.\n</post>\n</thread_context>"));
  assert.ok(!/A crosspost copy|Another topic/.test(prompt));
  await db.prepare("DELETE FROM events WHERE id LIKE 'ctx-%'").run();
  assert.ok(prompt.includes("adding capacity"), "full post body sent");
  assert.ok(prompt.includes("Delves for Midnight"), "full article body sent");
  for (const bad of ["Midnight tuning", "Beta wrap-up", "Old news", "transmog", "Zul'Aman"]) assert.ok(!prompt.includes(bad), `${bad} filtered out`);
  assert.equal(world.fetches["news:2"], 1, "new hotfix post fetched once");
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].embeds[0].title, /Login queues on launch/);
  const a0 = alerts()[0].embeds[0];
  assert.equal(a0.url, `https://us.forums.blizzard.com/en/wow/t/t/6001/4`, "the title links to the post");
  assert.equal(a0.description, "> **TL;DR:** Summary of: Login queues on launch\n\nWe are aware of long login queues and are adding capacity.");
  assert.deepEqual([a0.fields, a0.footer, a0.color], [undefined, undefined, 0xdc2626], "red bar; no fields or footer");
  assert.deepEqual(alerts()[0].allowed_mentions, { parse: [] });
  const ev = Object.fromEntries((await events()).map(e => [e.doc_key, e]));
  assert.equal(ev[`post:eu:${euCrosspost.id}`].state, "duplicate", "EU crosspost by another CM collapsed");
  assert.equal(ev[`post:us:${usRoutine.id}`].digest_state, "queued");
  assert.equal(ev["news:2"].relevant, 0, "Midnight-only hotfix post irrelevant");
  assert.equal((await doc("news:2")).watch_tier, 3, "hotfix post watched regardless");
  assert.equal(ev["news:3"].digest_state, "queued");
  assert.equal((await doc("news:3")).watch_tier, 0, "story article not watched");
  ok("launch batch: 1 batched Gemini call, 1 alert, crosspost collapsed, filters applied, hotfix post watched");

  // 3. Unchanged feeds → no work at all.
  await poll();
  s = await settle();
  assert.deepEqual([s.work, s.classify], [0, 0]);
  assert.equal(world.geminiCalls.length, 1);
  ok("unchanged feeds queue nothing and call no model");

  // 3b. (review #3) The sweeper retries the failed seeded baseline later; watching resumes.
  await db.prepare("UPDATE documents SET nudged_at = datetime('now', '-1 hour') WHERE key = 'news:7'").run();
  await poll(); await settle();
  const h7b = await doc("news:7");
  assert.deepEqual([h7b.status, h7b.watch_tier], ["ok", 3]);
  assert.ok(h7b.body.includes("Skyborne gliding"));
  assert.equal((await events("doc_key = 'news:7'")).length, 0, "baselines never create events");
  ok("failed seeded baseline is retried by the sweeper and watching resumes");

  // 3c. (audit #1) A forum region added later is seeded, not alerted: its last 48 h of posts are old news.
  await db.prepare("UPDATE kv SET key = 'seeded:us' WHERE key = 'seeded:us,eu'").run();
  const euOld = forumPost({ region: "eu", categoryId: 360, title: "Realm queues tonight", text: "We are aware of realm queues.", author: "Linxy", ageMs: 20 * HOUR, topicId: 7100, postNumber: 3 });
  world.euTracker = [...world.euTracker, euOld];
  await poll(); await settle();
  assert.equal((await doc(`post:eu:${euOld.id}`)).status, "seeded");
  assert.equal((await events(`doc_key = 'post:eu:${euOld.id}'`)).length, 0);
  assert.ok(await db.prepare("SELECT 1 FROM kv WHERE key = 'seeded:us,eu'").first());
  assert.equal(await db.prepare("SELECT 1 FROM kv WHERE key = 'seeded:us'").first(), null, "switching back to us later must seed again");
  ok("changing the forum regions seeds once instead of alerting on the new region's posts");

  // 3d. (audit #2) A seeded post whose baseline never loads stops being watched but stays 'seeded',
  //     so it can never look like a teaser-only item waiting for its full text.
  const neverLoads = forumPost({ region: "us", categoryId: 348, title: "Maintenance", text: "x", topicId: 7200 });
  world.postFail[`us:${neverLoads.id}`] = 99;
  await db.prepare(`INSERT INTO documents (key, kind, source, url, title, author, status, watch_tier, watch_until, fetch_attempts)
    VALUES (?, 'post', 'Blue Post (US)', 'u', 'Maintenance', 'a', 'seeded', 2, datetime('now', '+1 day'), 11)`).bind(`post:us:${neverLoads.id}`).run();
  await poll(); await settle();
  const gaveUp = await doc(`post:us:${neverLoads.id}`);
  assert.deepEqual([gaveUp.status, gaveUp.watch_tier, gaveUp.body], ["seeded", 0, null]);
  world.postFail[`us:${neverLoads.id}`] = 0;
  ok("a baseline that never loads stops watching and stays 'seeded'");

  // 3c. (review #1) Page down for the whole retry cycle → classified from its teaser; when the page
  //     recovers, the full text is classified as its own event instead of being silently dropped.
  world.newsHtml += newsCard(8, "WoW: Forever Profession Changes", "Changes are coming");
  world.articles["8"] = articlePage(["WoW: Forever professions: login queues for crafting orders are fixed; realms restart tonight."]);
  world.articleFail["8"] = 4;
  await poll(); await settle();
  let e8 = await events("doc_key = 'news:8'");
  assert.deepEqual(e8.map(e => e.id), ["news:8@new"]);
  assert.ok(e8[0].content.includes("Changes are coming"), "teaser used as a last resort");
  await db.prepare("UPDATE documents SET nudged_at = datetime('now', '-1 hour') WHERE key = 'news:8'").run();
  let alertsBefore = alerts().length;
  await poll(); await settle();
  e8 = await events("doc_key = 'news:8'");
  assert.deepEqual(e8.map(e => e.id).sort(), ["news:8@full", "news:8@new"]);
  const full = e8.find(e => e.id === "news:8@full");
  assert.ok(full.content.includes("crafting orders"));
  assert.equal(full.critical, 1);
  assert.equal(alerts().length, alertsBefore + 1, "the full text's critical content alerts");
  assert.ok((await doc("news:8")).body.includes("crafting orders"));
  ok("teaser-only item gets its full text classified once the page recovers (review #1)");

  // 3d. A one-sentence article whose listing teaser is the whole article (real ones are a sentence
  //     and a video) is a normal fetch, not a failed one.
  const oneLine = "Witness the creation of WoW: Forever's first legendary staff, forged by Weta.";
  world.newsHtml += newsCard(9, "WoW: Forever: Watch Forging Forever", oneLine);
  world.articles["9"] = `<html><body><article><p>${oneLine}</p><aside><div class="video"><iframe src="https://www.youtube-nocookie.com/embed/mFOkBPMKJhc?si=x"></iframe></div></aside></article></body></html>`;
  await poll(); await settle();
  assert.equal(world.fetches["news:9"], 1, "fetched once, not retried");
  assert.equal((await doc("news:9")).body, `https://youtu.be/mFOkBPMKJhc\n${oneLine}`, "its text is the body, after its video's link");
  ok("a short article that is all teaser is fetched normally; its video is linked");

  // 3e. A page whose text is shorter than its teaser is a failed fetch, video or not (the link line
  //     doesn't count as text).
  const teaser10 = "A teaser that is clearly longer than the stub the article page returns.";
  world.newsHtml += newsCard(10, "WoW: Forever: Stub page", teaser10);
  world.articles["10"] = `<html><body><article><p>Loading the article, please wait a moment or two.</p><iframe src="https://www.youtube.com/embed/mFOkBPMKJhc"></iframe></article></body></html>`;
  await poll(); await settle();
  assert.ok(world.fetches["news:10"] > 1, "retried as a failed fetch");
  ok("a stub page with a video still counts as a failed fetch");

  // 3d. (review #2) US and EU copies processed by two consumers at the same moment → one duplicate.
  const raceUs = forumPost({ region: "us", categoryId: 348, title: "Realm restart schedule", text: "All Normal realms restart at 03:00 for maintenance.", topicId: 6300, postNumber: 2 });
  const raceEu = forumPost({ region: "eu", categoryId: 360, title: "Realm restart schedule", text: "All Normal realms restart at 03:00 for maintenance.", author: "Linxy", topicId: 7300, postNumber: 2 });
  world.usTracker = [...world.usTracker, raceUs];
  world.euTracker = [...world.euTracker, raceEu];
  await poll();
  const raced = (await (await fakes.fetch("http://fakes/drain")).json()).work;
  assert.equal(raced.length, 2);
  await Promise.all(raced.map(m => worker.queue("forever-updates-work", [{ id: `race-${m.body.key}`, timestamp: new Date(), body: m.body, attempts: 1 }])));
  const states = (await events(`doc_key IN ('post:us:${raceUs.id}', 'post:eu:${raceEu.id}')`)).map(e => e.state).sort();
  assert.deepEqual(states, ["duplicate", "pending"]);
  alertsBefore = alerts().length;
  await settle();
  assert.equal(alerts().length, alertsBefore + 1, "one alert for the pair");
  ok("concurrent US/EU processing still collapses the crosspost (review #2)");

  // 3e. (review #7) Queue send fails after the event is stored → no refetch; the sweeper recovers it.
  const sendFail = forumPost({ region: "us", categoryId: 348, title: "Server queue update", text: "Queues are dropping on Normal realms.", topicId: 6400, postNumber: 3 });
  world.usTracker = [...world.usTracker, sendFail];
  await fakes.fetch("http://fakes/failsend?n=1");
  await poll();
  s = await settle({ retries: false });
  assert.equal(s.retried, 0, "work message acked, not retried");
  assert.equal(world.fetches[`post:us:${sendFail.id}`], 1, "page not refetched");
  const sfId = `post:us:${sendFail.id}@new`;
  assert.equal((await events(`id = '${sfId}'`))[0].state, "pending");
  await db.prepare("UPDATE events SET nudged_at = datetime('now', '-1 hour') WHERE id = ?").bind(sfId).run();
  await poll(); await settle();
  assert.equal((await events(`id = '${sfId}'`))[0].state, "done");
  ok("failed classify enqueue doesn't refetch; the sweeper delivers it (review #7)");

  // 3f. (review #6) More text than one Gemini call allows: the rest waits for Gemini's next batch
  //     instead of going to Workers AI with a 6,000-character excerpt.
  const long = i => articlePage([`WoW: Forever patch notes part ${i}.`, ...Array.from({ length: 300 }, (_, j) => `Line ${j}: ${"x".repeat(95)}`)]);
  for (const id of [11, 12, 13, 14]) { world.articles[String(id)] = long(id); world.newsHtml += newsCard(id, `WoW: Forever Patch Notes ${id}`, "Long notes"); }
  const gem0 = world.geminiCalls.length;
  const ai0 = (await ai()).calls;
  await poll(); await settle();
  assert.equal((await ai()).calls, ai0, "Workers AI not used while Gemini is healthy");
  assert.equal(world.geminiCalls.length, gem0 + 2, "overflow classified by a second Gemini call");
  const by = (await events("doc_key IN ('news:11','news:12','news:13','news:14')")).map(e => e.classified_by);
  assert.deepEqual(by, ["gemini", "gemini", "gemini", "gemini"]);
  ok("batch overflow waits for Gemini instead of falling back to Workers AI (review #6)");

  // 3g. A Forever-forum copy of a news article (header image + "View Full Article") is not triaged
  //     itself: the article is, from the news feed. Its "realm queues" teaser would otherwise alert.
  const pointer = forumPost({ region: "us", categoryId: 348, title: "Choose Your Ruleset in WoW: Forever", text: "x", topicId: 6500 });
  world.posts[`us:${pointer.id}`].cooked =
    `<p><a href="https://bnetcmsus-a.akamaihd.net/cms/blog_header/qk/QK1.jpg"><img src="https://bnetcmsus-a.akamaihd.net/cms/blog_header/qk/QK1.jpg" alt="Choose Your Ruleset"></a></p>` +
    `<p>Pointer teaser: realm queues explained before launch.</p><p><a href="https://worldofwarcraft.com/en-us/news/21">View Full Article</a></p>`;
  world.usTracker = [...world.usTracker, pointer];
  world.newsHtml += newsCard(21, "Choose Your Ruleset in WoW: Forever", "Normal, PvP and Roleplaying");
  world.articles["21"] = articlePage(["WoW: Forever offers Normal, PvP and Roleplaying rulesets.", "Pick one when you create a character."]);
  const gem1 = world.geminiCalls.length;
  const alerts1 = alerts().length;
  await poll(); await settle();
  const [pe] = await events(`doc_key = 'post:us:${pointer.id}'`);
  assert.deepEqual([pe.state, pe.duplicate_of], ["duplicate", "news:21"], "the post defers to the article");
  assert.ok(!world.geminiCalls.slice(gem1).some(c => c.includes("Pointer teaser")), "the copy isn't sent to the model");
  assert.equal(alerts().length, alerts1, "the copy doesn't alert");
  assert.equal((await doc(`post:us:${pointer.id}`)).watch_tier, 0, "the copy isn't watched for edits");
  assert.equal((await events("doc_key = 'news:21'"))[0].digest_state, "queued", "the article is triaged as usual");
  assert.equal(pe.fingerprint, null, "an untriaged copy can't make a later event look like a crosspost");

  // The copy's own page stays down → its tracker excerpt ("[<title>] …") still identifies it.
  const copyHeader = title => `<a href="https://bnetcmsus-a.akamaihd.net/cms/blog_header/qk/QK2.jpg">[${title}]</a>`;
  const downCopy = forumPost({ region: "us", categoryId: 348, title: "Login Queue Changes for Launch", text: "x", topicId: 6501 });
  downCopy.excerpt = `${copyHeader(downCopy.title)} Excerpt teaser: realm queues at launch&hellip;`;
  world.postFail[`us:${downCopy.id}`] = 99;
  // A copy of an article the news title filter drops is triaged as a post (it's in the Forever forum).
  const storeCopy = forumPost({ region: "us", categoryId: 348, title: "Add the Skyborne Glider to your Collection", text: "x", topicId: 6502 });
  world.posts[`us:${storeCopy.id}`].cooked = world.posts[`us:${pointer.id}`].cooked
    .replace("Pointer teaser: realm queues explained before launch.", "Store copy teaser.").replace("/news/21", "/news/22");
  // Found only through search (e.g. the tracker request failed): the excerpt starts with the image URL.
  const searchCopy = { id: 9990, created_at: iso(5 * 60_000), username: "Kaivax", post_number: 1, topic_id: 6503,
    blurb: "https://bnetcmsus-a.akamaihd.net/cms/blog_header/qk/QK3.jpg Realm Layers Explained Search teaser: layers and queues" };
  world.usSearch = { posts: [...world.usSearch.posts, searchCopy], topics: [...world.usSearch.topics, { id: 6503, title: "Realm Layers Explained", slug: "r", category_id: 348 }] };
  world.postFail[`us:9990`] = 99;
  world.usTracker = [...world.usTracker, downCopy, storeCopy];
  await poll(); await settle();
  const [de] = await events(`doc_key = 'post:us:${downCopy.id}'`);
  assert.deepEqual([de.state, de.duplicate_of], ["duplicate", "news"], "excerpt-only copy still defers (article id unknown)");
  assert.ok(!world.geminiCalls.slice(gem1).some(c => /Excerpt teaser|Search teaser/.test(c)), "excerpts aren't sent to the model");
  const [sce] = await events("doc_key = 'post:us:9990'");
  assert.deepEqual([sce.state, sce.duplicate_of], ["duplicate", "news"], "a search-only copy defers too");
  assert.equal(alerts().length, alerts1, "no alert from either copy");
  const [se] = await events(`doc_key = 'post:us:${storeCopy.id}'`);
  assert.deepEqual([se.state, se.duplicate_of], ["done", null], "copy of a filtered-out article is triaged");
  assert.ok(world.geminiCalls.some(c => c.includes("Store copy teaser")));
  // The page comes back: the full text is another untriaged duplicate, now with the article id.
  world.postFail[`us:${downCopy.id}`] = 0;
  world.posts[`us:${downCopy.id}`].cooked = world.posts[`us:${pointer.id}`].cooked.replace("/news/21", "/news/23");
  await db.prepare("UPDATE documents SET nudged_at = datetime('now', '-1 hour') WHERE key = ?").bind(`post:us:${downCopy.id}`).run();
  const gem2 = world.geminiCalls.length;
  await poll(); await settle();
  const recovered = await events(`doc_key = 'post:us:${downCopy.id}'`);
  assert.deepEqual(recovered.map(e => [e.id.split("@")[1], e.state, e.duplicate_of]).sort(), [["full", "duplicate", "news:23"], ["new", "duplicate", "news"]]);
  assert.equal(world.geminiCalls.length, gem2, "recovery calls no model");
  assert.equal(alerts().length, alerts1, "and sends no alert");
  ok("a forum copy of a news article defers to the article: no model call, no alert, not watched");

  // 3h. The same hotfix notes as a news article and as a Forever-forum reply, under different
  //     titles: one alert. But a copy of an article judged irrelevant is triaged itself, since a
  //     Forever-forum post is always relevant.
  const notes = ["Fixed login queues getting stuck on Normal realms after a disconnect.", "Fixed a bug causing unread mail to show the wrong sender for all players.", "Fixed a bug that was causing some mail to arrive in about two minutes."];
  const plain = ["Fixed an issue where the Hawk pet dealt less melee damage than intended.", "Fixed a bug where pets had more health than intended after resurrecting.", "Fixed an issue where some tooltips showed the wrong mana cost values."];
  world.newsHtml += newsCard(31, "WoW: Forever Hotfixes - November 10, 2026", "Hotfixes") + newsCard(32, "Hotfixes: November 11, 2026", "Hotfixes");
  world.articles["31"] = articlePage(["<b>November 10, 2026</b>", ...notes]);
  world.articles["32"] = articlePage(["<b>November 11, 2026</b>", ...plain]);
  await poll(); await settle();
  assert.deepEqual((await events("doc_key IN ('news:31','news:32')")).map(e => [e.doc_key, e.relevant, e.critical]), [["news:31", 1, 1], ["news:32", 0, 0]]);
  const alerts3h = alerts().length;
  // An earlier copy, stored as a duplicate of the article before it was judged irrelevant, doesn't
  // stand in for it either.
  const [n32] = await events("doc_key = 'news:32'");
  await db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, fingerprint, state, duplicate_of)
    VALUES ('ghost@new', 'post:eu:ghost', 'new', 'Blue Post (EU)', 't', 'u', 'Linxy', 'c', ?, 'duplicate', 'news:32@new')`).bind(n32.fingerprint).run();
  const sameNotes = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Hotfixes - November 6, 2026", text: ["<b>November 10, 2026</b>", ...notes].join("\n"), topicId: 6600, postNumber: 6 });
  const samePlain = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Hotfixes - November 6, 2026", text: ["<b>November 11, 2026</b>", ...plain].join("\n"), topicId: 6600, postNumber: 7 });
  world.usTracker = [...world.usTracker, sameNotes, samePlain];
  await poll(); await settle();
  const [dupNotes] = await events(`doc_key = 'post:us:${sameNotes.id}'`);
  const [ownPlain] = await events(`doc_key = 'post:us:${samePlain.id}'`);
  assert.deepEqual([dupNotes.state, dupNotes.duplicate_of], ["duplicate", "news:31@new"], "same notes, other source and title: a duplicate");
  assert.equal(alerts().length, alerts3h, "no second alert");
  assert.deepEqual([ownPlain.state, ownPlain.duplicate_of, ownPlain.relevant, ownPlain.digest_state], ["done", null, 1, "queued"], "copy of an irrelevant article is triaged");
  // The copy arrives while the article still waits for the model: stored as a duplicate, then
  // triaged itself once the article is judged irrelevant.
  const racePlain = ["Fixed an issue where some quest items could not be looted by a group.", "Fixed a bug where vendors sold reagents at the wrong price for some players.", "Fixed an issue where flight paths sometimes skipped an intermediate stop."];
  world.newsHtml += newsCard(33, "Hotfixes: November 12, 2026", "Hotfixes");
  world.articles["33"] = articlePage(["<b>November 12, 2026</b>", ...racePlain]);
  await poll(); await settle({ classify: false });
  const raceCopy = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Hotfixes - November 6, 2026", text: ["<b>November 12, 2026</b>", ...racePlain].join("\n"), topicId: 6600, postNumber: 8 });
  const raceCopy2 = forumPost({ region: "us", categoryId: 348, title: "Hotfixes", text: ["<b>November 12, 2026</b>", ...racePlain].join("\n"), topicId: 6601, postNumber: 2, ageMs: 9 * 60_000 });
  world.usTracker = [...world.usTracker, raceCopy, raceCopy2];
  await poll(); await settle({ classify: false });
  assert.deepEqual((await events(`doc_key IN ('post:us:${raceCopy.id}', 'post:us:${raceCopy2.id}')`)).map(e => [e.state, e.duplicate_of]), [["duplicate", "news:33@new"], ["duplicate", "news:33@new"]]);
  await settle();
  assert.equal((await events("doc_key = 'news:33'"))[0].relevant, 0);
  await poll(); await settle();
  const [lateCopy] = await events(`doc_key = 'post:us:${raceCopy.id}'`);
  assert.deepEqual([lateCopy.state, lateCopy.duplicate_of, lateCopy.relevant, lateCopy.digest_state], ["done", null, 1, "queued"], "copy of an article judged irrelevant later is triaged");
  const [lateCopy2] = await events(`doc_key = 'post:us:${raceCopy2.id}'`);
  assert.deepEqual([lateCopy2.state, lateCopy2.duplicate_of], ["duplicate", lateCopy.id], "a second copy defers to the first: still one item");
  await db.prepare("UPDATE events SET digest_state = 'sent' WHERE id IN (?, ?)").bind(ownPlain.id, lateCopy.id).run(); // keeps the digest tests' counts
  ok("the same notes from news and forum alert once; a copy of an irrelevant article is triaged itself");

  // 3i. A hotfix reply whose thread is titled a day ahead of its notes (2026-12-01): the title takes
  //     the notes' date, so the alert shows it once, in the title.
  const aheadAlerts = alerts().length;
  const ahead = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Hotfixes - December 2, 2026", text: ["<b>December 1, 2026</b>", "<b>Classes</b>", "Fixed login queues getting stuck on PvP realms for players after a disconnect."].join("\n"), topicId: 6700, postNumber: 3 });
  world.usTracker = [...world.usTracker, ahead];
  await poll(); await settle();
  const [aheadEv] = await events(`doc_key = 'post:us:${ahead.id}'`);
  assert.equal(aheadEv.title, "WoW: Forever Hotfixes - December 1, 2026");
  assert.equal((await doc(`post:us:${ahead.id}`)).title, "WoW: Forever Hotfixes - December 1, 2026");
  assert.equal(alerts().length, aheadAlerts + 1);
  const aheadEmbed = alerts().at(-1).embeds[0];
  assert.equal(aheadEmbed.title, "WoW: Forever Hotfixes - December 1, 2026");
  assert.equal(aheadEmbed.description.split("\n")[1], "### Classes", "no date line under the TL;DR");
  await poll(); await settle();
  assert.equal(alerts().length, aheadAlerts + 1, "no second alert");
  ok("a hotfix reply under a thread title a day ahead: titled with its notes' date, which isn't repeated above them");

  // 3j. Each alert's message IDs are saved: the owner's channel ('') and every subscribed channel.
  {
    const hid = "700000000000000001";
    await db.prepare("INSERT INTO webhooks (id, token, channel_id, manage_hash) VALUES (?, ?, ?, 'h')").bind(hid, `tok_${hid}_${"x".repeat(40)}`, `${hid}00`).run();
    const saveAlert = forumPost({ region: "us", categoryId: 348, title: "Realms offline for repairs", text: "Emergency maintenance in progress.", topicId: 6710, postNumber: 3 });
    world.usTracker = [...world.usTracker, saveAlert];
    await poll(); await settle();
    const [saveEv] = await events(`doc_key = 'post:us:${saveAlert.id}'`);
    assert.equal(saveEv.alert_state, "sent");
    const saved = (await db.prepare("SELECT webhook_id, message_id FROM alert_messages WHERE alert_id = ? ORDER BY webhook_id").bind(saveEv.id).all()).results;
    assert.deepEqual(saved.map(r => r.webhook_id), ["", hid]);
    assert.ok(saved.every(r => /^\d+$/.test(r.message_id)));
    await db.batch([
      db.prepare("DELETE FROM deliveries WHERE webhook_id = ?").bind(hid),
      db.prepare("DELETE FROM webhooks WHERE id = ?").bind(hid)
    ]);
    ok("alert message IDs are saved for the owner's channel and each subscriber");
  }

  // 3k. An alert edit, once its window ends, edits the alert in every channel it went to and posts a
  //     linked Edit message under it.
  {
    const sub = "700000000000000002", gone = "700000000000000003", alertId = "post:us:edit-test@new";
    const ownerMid = "5000001", subMid = "5000002", goneMid = "5000003";
    const addHook = hid => db.prepare("INSERT INTO webhooks (id, token, guild_id, channel_id, manage_hash) VALUES (?, ?, ?, ?, 'h')")
      .bind(hid, `tok_${hid}_${"x".repeat(40)}`, `9000${hid}`, `${hid}00`).run();
    await addHook(sub);
    await db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, summary, alert_state, created_at)
      VALUES (?, 'post:us:edit-test', 'new', 'Blue Post (US)', 'Mob health fixed', 'https://us.forums.blizzard.com/en/wow/t/t/7000/1', 'Kaivax',
              'Murlocs in Elwynn now have 12 health.', 'done', 1, 1, 'Murloc health corrected.', 'sent', datetime('now', '-1 hour'))`).bind(alertId).run();
    await db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, '', ?, '100'), (?, ?, ?, ?)")
      .bind(alertId, ownerMid, alertId, sub, subMid, `${sub}00`).run();
    const addEdit = (id, notes) => db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, ?, datetime('now', '-1 minute'))")
      .bind(id, alertId, JSON.stringify(notes)).run();
    const editRow = id => db.prepare("SELECT state, owner_state FROM alert_edits WHERE id = ?").bind(id).first();
    const notices = () => world.discord.filter(m => m.content?.startsWith("✏️ **Edit:**"));

    const id = `${alertId}|c1`;
    await addEdit(id, ["15 → 12 health"]);
    const edits0 = world.discordEdits.length, notices0 = notices().length;
    queueWork({ t: "edit", id }); await settle();
    const ownerEdit = world.discordEdits.slice(edits0).find(e => e.mid === ownerMid);
    assert.equal(ownerEdit.hookId, "1");
    assert.deepEqual(ownerEdit.body.allowed_mentions, { parse: [] });
    assert.equal(ownerEdit.body.content, undefined, "the role mention isn't touched");
    assert.equal(ownerEdit.body.embeds[0].title, "Mob health fixed");
    const subEdit = world.discordEdits.slice(edits0).find(e => e.mid === subMid);
    assert.equal(subEdit.hookId, sub);
    assert.equal(subEdit.body.content, undefined);
    const posted = notices().slice(notices0);
    assert.equal(posted.length, 2, "one in each channel");
    assert.ok(posted.every(n => n.content.includes("15 → 12 health") && n.allowed_mentions?.parse?.length === 0));
    assert.ok(posted.some(n => n.content.includes(`https://discord.com/channels/90001/100/${ownerMid}`)));
    assert.ok(posted.some(n => n.content.includes(`https://discord.com/channels/9000${sub}/${sub}00/${subMid}`)));
    assert.deepEqual(await editRow(id), { state: "sent", owner_state: "sent" });
    assert.equal((await db.prepare("SELECT state FROM deliveries WHERE broadcast_id = ? AND webhook_id = ?").bind(`edit:${id}`, sub).first()).state, "sent");
    assert.equal((await db.prepare("SELECT value FROM kv WHERE key = 'owner:guild:1'").first())?.value, "90001");

    // The owner's channel failing for good doesn't stop the subscriber's edit (frozen and fanned out
    // first). A subscriber that deleted its alert: that delivery fails; the webhook stays, last_error untouched.
    await addHook(gone);
    await db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, ?, ?, ?)").bind(alertId, gone, goneMid, `${gone}00`).run();
    world.deletedMessages.add(goneMid);
    world.webhookFail["1"] = 99;
    const id2 = `${alertId}|c2`;
    await addEdit(id2, ["Now 10 health"]);
    const notices1 = notices().length;
    queueWork({ t: "edit", id: id2 }); await settle();
    world.webhookFail["1"] = 0;
    assert.equal((await editRow(id2)).owner_state, "failed");
    assert.equal((await db.prepare("SELECT attempts FROM alert_edits WHERE id = ?").bind(id2).first()).attempts, 8);
    assert.deepEqual(notices().slice(notices1).map(n => n.content.includes(subMid)), [true], "only the subscriber's Edit message");
    const goneDelivery = await db.prepare("SELECT state, last_error FROM deliveries WHERE broadcast_id = ? AND webhook_id = ?").bind(`edit:${id2}`, gone).first();
    assert.deepEqual(goneDelivery, { state: "failed", last_error: "message deleted" });
    const goneHook = await db.prepare("SELECT last_error FROM webhooks WHERE id = ?").bind(gone).first();
    assert.ok(goneHook, "the webhook stays");
    assert.equal(goneHook.last_error, null);

    // An edit whose window hasn't ended waits for it; the sweeper queues it once it's due.
    world.deletedMessages.delete(goneMid);
    const id3 = `${alertId}|c3`;
    await db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, '[\"Now 9 health\"]', datetime('now', '+5 minutes'))").bind(id3, alertId).run();
    queueWork({ t: "edit", id: id3 });
    assert.equal((await settle({ retries: false })).retried, 1, "not due yet: retried later");
    assert.equal((await editRow(id3)).state, "pending");
    parked.splice(0);
    // Its delayed message comes at due_at; the sweeper backs it up 2 minutes later, so the two don't race.
    await db.prepare("UPDATE alert_edits SET due_at = datetime('now', '-1 minute') WHERE id = ?").bind(id3).run();
    await poll(); await settle();
    assert.equal((await editRow(id3)).state, "pending", "not yet the sweeper's");
    await db.prepare("UPDATE alert_edits SET due_at = datetime('now', '-3 minutes'), nudged_at = NULL WHERE id = ?").bind(id3).run();
    const notices2 = notices().length;
    await poll(); await settle();
    assert.deepEqual(await editRow(id3), { state: "sent", owner_state: "sent" });
    assert.equal(notices().length, notices2 + 3, "owner and both subscribers");

    // Two first deliveries for the same due edit (its delayed message and the sweeper's), the second
    // arriving while the first is editing the owner's channel: one owner Edit message.
    const id4 = `${alertId}|c4`;
    await addEdit(id4, ["Now 8 health"]);
    const ownerNotices = () => world.discord.filter((m, i) => world.discordTo[i] === "1" && m.content?.startsWith("✏️ **Edit:**")).length;
    const owner0 = ownerNotices();
    let raced = null;
    world.onWebhookPost = async hid => {
      if (hid !== "1") return;
      world.onWebhookPost = null;
      raced = await worker.queue("forever-updates-work", [{ id: `m${++msgSeq}`, timestamp: new Date(), body: { t: "edit", id: id4 }, attempts: 1 }]);
    };
    queueWork({ t: "edit", id: id4 }); await settle();
    world.onWebhookPost = null;
    assert.equal(raced?.outcome, "ok");
    assert.deepEqual(await editRow(id4), { state: "sent", owner_state: "sent" });
    assert.equal(ownerNotices(), owner0 + 1, "exactly one owner Edit message");

    // A queue retry (attempt 2) arriving while a sweeper run holds the claim and is editing the
    // owner's channel: only the claim's holder edits it, so one owner Edit message.
    const id6 = `${alertId}|c6`;
    await addEdit(id6, ["Now 7 health"]);
    const owner6 = ownerNotices();
    let retried6 = null;
    world.onWebhookPost = async hid => {
      if (hid !== "1") return;
      world.onWebhookPost = null;
      retried6 = await worker.queue("forever-updates-work", [{ id: `m${++msgSeq}`, timestamp: new Date(), body: { t: "edit", id: id6 }, attempts: 2 }]);
    };
    queueWork({ t: "edit", id: id6 }); await settle();
    world.onWebhookPost = null;
    assert.equal(retried6?.outcome, "ok");
    assert.deepEqual(await editRow(id6), { state: "sent", owner_state: "sent" });
    assert.equal(ownerNotices(), owner6 + 1, "a retry racing the sweeper: one owner Edit message");

    // An alert that went to no other channel: no edit broadcast, no fan-out message.
    const soloId = "post:us:edit-solo@new", id7 = `${soloId}|c7`;
    await db.batch([
      db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, summary, alert_state, created_at)
        VALUES (?, 'post:us:edit-solo', 'new', 'Blue Post (US)', 'Solo', 'https://us.forums.blizzard.com/en/wow/t/t/7001/1', 'Kaivax', 'Solo text.', 'done', 1, 1, 'Solo.', 'sent', datetime('now', '-1 hour'))`).bind(soloId),
      db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, '', '5000007', '100')").bind(soloId),
      db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, '[\"Solo fixed\"]', datetime('now', '-1 minute'))").bind(id7, soloId)
    ]);
    queueWork({ t: "edit", id: id7 });
    assert.equal((await settle()).work, 1, "no fanout message");
    assert.deepEqual(await editRow(id7), { state: "sent", owner_state: "sent" });
    assert.equal(await db.prepare("SELECT 1 FROM broadcasts WHERE id = ?").bind(`edit:${id7}`).first(), null, "no edit broadcast");

    // An older edit's channel delivery fails (429) and is retried after a newer edit went out: the
    // retry PATCHes the alert as it is now (its broadcast's payload), not its own older copy.
    const lateId = "post:us:edit-late@new", lateMid = "5000008";
    const alertJson = text => JSON.stringify({ embeds: [{ title: "Late", description: text }], allowed_mentions: { parse: [] } });
    await db.batch([
      db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, summary, alert_state, created_at)
        VALUES (?, 'post:us:edit-late', 'new', 'Blue Post (US)', 'Late', 'https://us.forums.blizzard.com/en/wow/t/t/7002/1', 'Kaivax', 'Version A text.', 'done', 1, 1, 'Late.', 'sent', datetime('now', '-1 hour'))`).bind(lateId),
      db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, ?, ?, ?)").bind(lateId, sub, lateMid, `${sub}00`),
      db.prepare("INSERT INTO broadcasts (id, kind, payload) VALUES (?, 'alert', ?)").bind(lateId, alertJson("Version A text."))
    ]);
    const editA = `${lateId}|cA`, editB = `${lateId}|cB`;
    await db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, '[\"A\"]', datetime('now', '-1 minute'))").bind(editA, lateId).run();
    world.webhook429[sub] = 1;
    queueWork({ t: "edit", id: editA }); await settle();
    assert.equal((await db.prepare("SELECT state FROM deliveries WHERE broadcast_id = ?").bind(`edit:${editA}`).first()).state, "pending", "A's delivery waits for a retry");
    // Correction B: the alert's text and stored payload now say B; B's edit goes out.
    await db.batch([
      db.prepare("UPDATE events SET content = 'Version B text.' WHERE id = ?").bind(lateId),
      db.prepare("UPDATE broadcasts SET payload = ? WHERE id = ?").bind(alertJson("Version B text."), lateId),
      db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, '[\"B\"]', datetime('now', '-1 minute'))").bind(editB, lateId)
    ]);
    queueWork({ t: "edit", id: editB }); await settle();
    await db.prepare("UPDATE deliveries SET claimed_at = datetime('now', '-4 minutes') WHERE broadcast_id = ?").bind(`edit:${editA}`).run();
    queueWork({ t: "fanout", id: `edit:${editA}` }); await settle();
    const latePatches = world.discordEdits.filter(e => e.mid === lateMid);
    assert.equal(latePatches.length, 2, "B's edit, then A's retry");
    assert.ok(latePatches.every(p => p.body.embeds[0].description.includes("Version B text.")), "the last PATCH still says B");
    assert.equal(latePatches.at(-1).body.content, undefined, "the role mention isn't touched");

    // Overlapping edit jobs are serialized per alert and channel (R2). While edit B's PATCH is in
    // flight, correction C lands and C's edit job starts: it's deferred (the owner's job returns a
    // retry in 60 s; a subscriber delivery stays pending and its part re-queues itself), B's job
    // PATCHes C once more after its own request, and C's job then runs and PATCHes C.
    const nested = body => worker.queue("forever-updates-work", [{ id: `m${++msgSeq}`, timestamp: new Date(), body, attempts: 1 }]);
    const seedRace = (alertIdR, mid, viaOwner) => db.batch([
      db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, summary, alert_state, created_at)
        VALUES (?, ?, 'new', 'Blue Post (US)', 'Race', 'https://us.forums.blizzard.com/en/wow/t/t/7003/1', 'Kaivax', 'Version B text.', 'done', 1, 1, 'Race.', 'sent', datetime('now', '-1 hour'))`).bind(alertIdR, alertIdR.split("@")[0]),
      db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, ?, ?, ?)").bind(alertIdR, viaOwner ? "" : sub, mid, viaOwner ? "100" : `${sub}00`),
      ...(viaOwner ? [] : [db.prepare("INSERT INTO broadcasts (id, kind, payload) VALUES (?, 'alert', ?)").bind(alertIdR, alertJson("Version B text."))]),
      db.prepare("INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, '[\"B\"]', datetime('now', '-1 minute'))").bind(`${alertIdR}|cB`, alertIdR)
    ]);
    // Correction `v` commits: the alert's text and stored payload, and its pending edit row (cC).
    const commit = (alertIdR, v) => db.batch([
      db.prepare("UPDATE events SET content = ? WHERE id = ?").bind(`Version ${v} text.`, alertIdR),
      db.prepare("UPDATE broadcasts SET payload = ? WHERE id = ?").bind(alertJson(`Version ${v} text.`), alertIdR),
      db.prepare(`INSERT INTO alert_edits (id, alert_id, notes, due_at) VALUES (?, ?, ?, datetime('now', '-1 minute'))
        ON CONFLICT(id) DO UPDATE SET notes = excluded.notes`).bind(`${alertIdR}|cC`, alertIdR, JSON.stringify([v]))
    ]);
    // The newer job (cC) runs now; the owner's, if deferred, is re-delivered once the test settles.
    const runNewer = async (alertIdR, viaOwner, deferred) => {
      const r = await nested({ t: "edit", id: `${alertIdR}|cC` });
      if (r.retryMessages?.length) deferred.push({ t: "edit", id: `${alertIdR}|cC` });
      if (!viaOwner) await nested({ t: "fanout", id: `edit:${alertIdR}|cC` });
    };
    const texts = mid => world.discordEdits.filter(e => e.mid === mid).map(e => e.body.embeds[0].description.match(/Version (\w)/)[1]).join("");
    const race = async ({ alertIdR, mid, hook, viaOwner }) => {
      await seedRace(alertIdR, mid, viaOwner);
      const deferred = [];
      world.onWebhookPost = async hid => {
        if (hid !== hook) return;
        world.onWebhookPost = null;
        await commit(alertIdR, "C");
        await runNewer(alertIdR, viaOwner, deferred);
      };
      queueWork({ t: "edit", id: `${alertIdR}|cB` }); await settle();
      world.onWebhookPost = null;
      assert.equal(deferred.length, viaOwner ? 1 : 0, "the owner's newer job was deferred");
      deferred.forEach(queueWork); await settle();
      assert.equal(texts(mid), "BCC", `${viaOwner ? "owner" : "subscriber"}: B's PATCH, B's job re-PATCHes C, then C's job runs after it`);
    };
    await race({ alertIdR: "post:us:edit-race1@new", mid: "5000009", hook: "1", viaOwner: true });
    await race({ alertIdR: "post:us:edit-race2@new", mid: "5000010", hook: sub, viaOwner: false });

    // GPT's sequence: B's PATCH completes; the older job reads C and starts its corrective PATCH C;
    // correction D commits; the newer job would PATCH D and finish; the older PATCH C completes.
    // Serialized, the newer job waits, so Discord ends on D, the stored text.
    const replay = async ({ alertIdR, mid, hook, viaOwner }) => {
      await seedRace(alertIdR, mid, viaOwner);
      const deferred = [];
      let patches = 0;
      world.onWebhookPost = async (hid, method) => {
        if (hid !== hook || method !== "PATCH") return;
        patches++;
        if (patches === 1) await commit(alertIdR, "C");
        if (patches === 2) { await commit(alertIdR, "D"); await runNewer(alertIdR, viaOwner, deferred); }
      };
      queueWork({ t: "edit", id: `${alertIdR}|cB` }); await settle();
      deferred.forEach(queueWork); await settle();
      world.onWebhookPost = null;
      const last = world.discordEdits.filter(e => e.mid === mid).at(-1).body;
      const stored = await db.prepare("SELECT e.content, b.payload FROM events e LEFT JOIN broadcasts b ON b.id = e.id WHERE e.id = ?").bind(alertIdR).first();
      assert.equal(stored.content, "Version D text.");
      if (viaOwner) assert.ok(last.embeds[0].description.includes(stored.content), `owner: Discord shows the stored text, not ${texts(mid)}`);
      else assert.deepEqual(last, JSON.parse(stored.payload), `subscriber: Discord shows the stored payload, not ${texts(mid)}`);
    };
    await replay({ alertIdR: "post:us:edit-race3@new", mid: "5000011", hook: "1", viaOwner: true });
    await replay({ alertIdR: "post:us:edit-race4@new", mid: "5000012", hook: sub, viaOwner: false });

    await db.batch([
      db.prepare("DELETE FROM deliveries WHERE webhook_id IN (?, ?)").bind(sub, gone),
      db.prepare("DELETE FROM broadcasts WHERE id LIKE 'edit:post:us:edit-%' OR id LIKE 'post:us:edit-%'"),
      db.prepare("DELETE FROM webhooks WHERE id IN (?, ?)").bind(sub, gone),
      db.prepare("DELETE FROM alert_messages WHERE alert_id LIKE 'post:us:edit-%'"),
      db.prepare("DELETE FROM alert_edits WHERE alert_id LIKE 'post:us:edit-%'"),
      db.prepare("DELETE FROM events WHERE id LIKE 'post:us:edit-%'")
    ]);
    ok("an alert edit updates every channel's message and posts one Edit message each");
  }

  // 3l. Corrections: Blizzard fixes a post that already alerted. Gemini sorts the changed lines; the
  //     alert's stored text is corrected and an edit queued; only new notes are released as an alert.
  {
    const MARKER = "[EDITED: lines marked [NEW] were added since the last check]", DATE = "**December 1, 2026**";
    const TITLE = "WoW: Forever Hotfixes - December 1, 2026";
    const wrong = "- Stamina gives 15 health.", right = "- Stamina gives 12 health.";
    const rested = "- Rested experience builds 5% faster in inns.", restedFixed = "- Rested experience builds 10% faster in inns.";
    const other = "- Fixed a bug where mounts ran slowly in Ashenvale.";
    const urgentLine = "Realms will restart for emergency maintenance at 3 PM today.";
    let seq = 0;
    // A sent alert of a post, delivered `deliveredHoursAgo` ago to the owner's channel.
    const seedAlert = async ({ content = [DATE, wrong, rested, other].join("\n"), deliveredHoursAgo = 1, title = TITLE } = {}) => {
      const key = `post:us:corr-${++seq}`, alertId = `${key}@new`, url = `https://us.forums.blizzard.com/en/wow/t/t/${7100 + seq}/3`;
      await db.batch([
        db.prepare(`INSERT INTO documents (key, kind, region, source, url, title, author, body, status) VALUES (?, 'post', 'us', 'Blue Post (US)', ?, ?, 'Kaivax', ?, 'ok')`)
          .bind(key, url, title, content),
        db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, forum_verified, content, state, relevant, critical, summary, alert_state, created_at)
          VALUES (?, ?, 'new', 'Blue Post (US)', ?, ?, 'Kaivax', 1, ?, 'done', 1, 1, 'Stamina gives 15 health.', 'sent', datetime('now', '-2 hours'))`)
          .bind(alertId, key, title, url, content),
        db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id, created_at) VALUES (?, '', ?, '100', datetime('now', ?))")
          .bind(alertId, String(6_000_000 + seq), `-${deliveredHoursAgo} hours`)
      ]);
      return { key, alertId, url };
    };
    // A held edit of that post (its added lines marked [NEW]) and its corrections row.
    const seedHeld = async ({ key, url }, { removed = [wrong], added = [right], minutesAgo = 0, oldTitle = null, newTitle = null } = {}) => {
      const heldId = `${key}@h${++seq}`, ago = `-${minutesAgo} minutes`;
      const lines = ls => JSON.stringify(ls.map(line => ({ line, section: DATE })));
      await db.batch([
        db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, forum_verified, content, state, created_at)
          VALUES (?, ?, 'edit', 'Blue Post (US)', ?, ?, 'Kaivax', 1, ?, 'held', datetime('now', ?))`)
          .bind(heldId, key, `${TITLE} (updated)`, url, [MARKER, DATE, ...added.map(l => `[NEW] ${l}`), other].join("\n"), ago),
        db.prepare("INSERT INTO corrections (event_id, doc_key, added, removed, old_title, new_title, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?))")
          .bind(heldId, key, lines(added), lines(removed), oldTitle, newTitle, ago)
      ]);
      return heldId;
    };
    const ev = id => db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first();
    const corr = id => db.prepare("SELECT state, attempts FROM corrections WHERE event_id = ?").bind(id).first();
    const editsOf = async id => (await db.prepare("SELECT notes FROM alert_edits WHERE alert_id = ?").bind(id).all()).results;
    const newLines = content => content.split("\n").filter(l => l.startsWith("[NEW] "));
    const notices = () => world.discord.filter(m => m.content?.startsWith("✏️ **Edit:**"));
    const sendDue = async alertId => { // the 10-minute window has ended: run the held edit job
      await db.prepare("UPDATE alert_edits SET due_at = datetime('now', '-1 minute') WHERE alert_id = ?").bind(alertId).run();
      releaseHeldEdits(); await settle();
    };

    // (a) A fixed number.
    {
      const alert = await seedAlert(), { alertId } = alert;
      const heldId = await seedHeld(alert);
      queueWork({ t: "correct", id: heldId }); await settle();
      const a = await db.prepare("SELECT content, summary FROM events WHERE id = ?").bind(alertId).first();
      assert.ok(a.content.includes("12 health") && !a.content.includes("15 health"));
      assert.equal(a.summary, "Corrected summary");
      assert.deepEqual(JSON.parse((await db.prepare("SELECT notes FROM alert_edits WHERE alert_id = ? AND state = 'pending'").bind(alertId).first()).notes), ["- Stamina gives 15 health. → - Stamina gives 12 health."]);
      assert.equal(world.heldEdits.length, 1);
      assert.deepEqual([world.heldEdits[0].body, world.heldEdits[0].delaySeconds], [{ t: "edit", id: `${alertId}|${heldId}` }, 600]);
      assert.deepEqual(Object.values(await db.prepare("SELECT state, classified_by FROM events WHERE id = ?").bind(heldId).first()), ["done", "correction"]);
      assert.equal((await corr(heldId)).state, "done");
      world.heldEdits.splice(0);
      ok("a corrected number fixes the alert's text and summary, queues one edit, and closes the held change");
    }

    // (b) A correction plus a new urgent line: only the new line stays [NEW] and alerts.
    {
      const alert = await seedAlert();
      const heldId = await seedHeld(alert, { added: [right, urgentLine] });
      const alerts0 = alerts().length;
      queueWork({ t: "correct", id: heldId }); await settle();
      const held = await ev(heldId);
      assert.deepEqual(newLines(held.content), [`[NEW] ${urgentLine}`]);
      assert.deepEqual([held.state, held.alert_state], ["done", "sent"]);
      const sent = alerts().slice(alerts0);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].embeds[0].title, `${TITLE} (updated)`);
      assert.ok(sent[0].embeds[0].description.includes("emergency maintenance") && !sent[0].embeds[0].description.includes("12 health"), "the correction isn't shown as new");
      assert.ok((await ev(alert.alertId)).content.includes("12 health"), "the original alert is corrected too");
      assert.equal((await editsOf(alert.alertId)).length, 1);
      world.heldEdits.splice(0);
      ok("a correction with a new urgent line: the alert is corrected and only the new line alerts, as (updated)");
    }

    // (c) Two corrections two minutes apart: one edit with both notes, one Edit message per channel.
    {
      const sub = "700000000000000004";
      await db.prepare("INSERT INTO webhooks (id, token, guild_id, channel_id, manage_hash) VALUES (?, ?, ?, ?, 'h')").bind(sub, `tok_${sub}_${"x".repeat(40)}`, `9000${sub}`, `${sub}00`).run();
      const alert = await seedAlert(), { alertId } = alert;
      await db.batch([
        db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, ?, '6100001', ?)").bind(alertId, sub, `${sub}00`),
        db.prepare("INSERT INTO broadcasts (id, kind, payload) VALUES (?, 'alert', '{}')").bind(alertId)
      ]);
      const first = await seedHeld(alert, { minutesAgo: 2 });
      const second = await seedHeld(alert, { removed: [rested], added: [restedFixed] });
      queueWork({ t: "correct", id: second }); queueWork({ t: "correct", id: first });
      assert.equal((await settle()).retried, 1, "the newer one waits for the older");
      const edits = await editsOf(alertId);
      assert.equal(edits.length, 1);
      assert.deepEqual(JSON.parse(edits[0].notes), [`${wrong} → ${right}`, `${rested} → ${restedFixed}`]);
      const content = (await ev(alertId)).content;
      assert.ok(content.includes("12 health") && content.includes("10% faster"));
      const payload = (await db.prepare("SELECT payload FROM broadcasts WHERE id = ?").bind(alertId).first()).payload;
      assert.ok(payload.includes("12 health") && payload.includes("10% faster"), "subscribers not yet sent get the corrected alert");
      assert.equal(world.heldEdits.length, 1, "one edit job");
      const n0 = notices().length;
      await sendDue(alertId);
      const posted = notices().slice(n0);
      assert.equal(posted.length, 2, "one Edit message per channel");
      assert.ok(posted.every(n => n.content.includes("12 health") && n.content.includes("10% faster")));
      await db.batch([
        db.prepare("DELETE FROM deliveries WHERE webhook_id = ?").bind(sub),
        db.prepare("DELETE FROM broadcasts WHERE id = ? OR id LIKE ?").bind(alertId, `edit:${alertId}|%`),
        db.prepare("DELETE FROM webhooks WHERE id = ?").bind(sub)
      ]);
      ok("two corrections in one window: applied in order, one edit with both notes, one Edit message per channel");
    }

    // (d) Gemini overloaded, with an urgent new line: the change alerts now and the correction waits.
    //     Once Gemini is back, the sweeper retries it: the original alert is corrected, not the (updated) one.
    {
      const alert = await seedAlert(), { alertId } = alert;
      const heldId = await seedHeld(alert, { added: [right, urgentLine] });
      world.geminiMode = "overloaded";
      const alerts0 = alerts().length;
      queueWork({ t: "correct", id: heldId }); await settle({ retries: false });
      assert.deepEqual(parked.splice(0).map(p => p.body), [{ t: "correct", id: heldId }], "the correction is retried later");
      const held = await ev(heldId);
      assert.equal(newLines(held.content).length, 2, "every added line stays marked");
      assert.equal(held.alert_state, "sent");
      assert.equal(alerts().length, alerts0 + 1, "the urgent line alerts now");
      assert.deepEqual(await corr(heldId), { state: "pending", attempts: 0 });
      assert.ok((await ev(alertId)).content.includes("15 health"));
      world.geminiMode = "ok";
      await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
      await db.prepare("UPDATE corrections SET nudged_at = datetime('now', '-21 minutes') WHERE event_id = ?").bind(heldId).run();
      await poll(); await settle();
      assert.equal((await corr(heldId)).state, "done");
      assert.ok((await ev(alertId)).content.includes("12 health"));
      assert.equal((await ev(heldId)).content, held.content, "the (updated) alert isn't touched");
      assert.equal((await editsOf(heldId)).length, 0);
      const n0 = notices().length;
      await sendDue(alertId);
      assert.equal(notices().length, n0 + 1, "an Edit message follows");
      ok("Gemini overloaded: a new urgent line alerts at once; the correction is applied once Gemini is back");
    }

    // (e) The alert went out 49 hours ago: too old to edit.
    {
      const alert = await seedAlert({ deliveredHoursAgo: 49 });
      const heldId = await seedHeld(alert);
      const calls0 = world.geminiCalls.length;
      queueWork({ t: "correct", id: heldId }); await settle();
      assert.equal((await corr(heldId)).state, "expired");
      assert.deepEqual(Object.values(await db.prepare("SELECT state, classified_by FROM events WHERE id = ?").bind(heldId).first()), ["done", "correction"]);
      assert.ok((await ev(alert.alertId)).content.includes("15 health"));
      assert.equal((await editsOf(alert.alertId)).length, 0);
      assert.equal(world.geminiCalls.length, calls0, "Gemini isn't asked");
      ok("an alert older than 48 hours isn't edited; its correction expires");
    }

    // (f) Gemini keeps answering garbage: the correction expires after 3 bad answers.
    {
      const alert = await seedAlert();
      const heldId = await seedHeld(alert);
      world.correctionJudge = () => "garbage";
      const calls0 = world.geminiCalls.length;
      queueWork({ t: "correct", id: heldId }); await settle();
      world.correctionJudge = null;
      assert.equal(world.geminiCalls.length, calls0 + 6, "3 tries, both models each");
      assert.equal((await corr(heldId)).state, "expired");
      assert.deepEqual(Object.values(await db.prepare("SELECT state, classified_by FROM events WHERE id = ?").bind(heldId).first()), ["done", "correction"]);
      assert.ok((await ev(alert.alertId)).content.includes("15 health"));
      assert.equal((await editsOf(alert.alertId)).length, 0);
      ok("Gemini answering garbage: the correction expires after 3 bad answers");
    }

    // (g) Gemini writes a note, but this copy already shows the corrected text: no edit.
    {
      const alert = await seedAlert({ content: [DATE, right, rested, other].join("\n") });
      const heldId = await seedHeld(alert);
      queueWork({ t: "correct", id: heldId }); await settle();
      const a = await ev(alert.alertId);
      assert.deepEqual([a.content, a.summary], [[DATE, right, rested, other].join("\n"), "Stamina gives 15 health."]);
      assert.equal((await editsOf(alert.alertId)).length, 0);
      assert.equal((await corr(heldId)).state, "done");
      assert.equal(world.heldEdits.length, 0);
      ok("a note alone never edits an alert whose text didn't change");
    }

    // (g2) The corrected line is past the alert's cut and its TL;DR stays: what it shows doesn't change, so
    // the stored text is corrected (a later change could bring the line into view) with no edit and no Edit message.
    const filler = Array.from({ length: 60 }, (_, i) => `- Note ${i}: a long line about class tuning that fills the alert well past its cut.`);
    {
      const alert = await seedAlert({ content: [DATE, ...filler, wrong].join("\n") });
      await db.prepare("INSERT INTO broadcasts (id, kind, payload) VALUES (?, 'alert', '{}')").bind(alert.alertId).run();
      const heldId = await seedHeld(alert);
      world.correctionJudge = input => ({ ...defaultCorrectionJudge(input), alerts: [] }); // the TL;DR is still right
      queueWork({ t: "correct", id: heldId }); await settle();
      world.correctionJudge = null;
      const a = await ev(alert.alertId);
      assert.deepEqual([a.content, a.summary], [[DATE, ...filler, right].join("\n"), "Stamina gives 15 health."]);
      const stored = (await db.prepare("SELECT payload FROM broadcasts WHERE id = ?").bind(alert.alertId).first()).payload;
      assert.ok(stored.includes("Note 0") && stored.includes("Stamina gives 15 health.") && !stored.includes("- Stamina gives 15"),
        "the stored broadcast is rebuilt from the corrected text (the TL;DR kept; the line itself is past the cut)");
      assert.equal((await editsOf(alert.alertId)).length, 0);
      assert.equal((await corr(heldId)).state, "done");
      assert.equal(world.heldEdits.length, 0);
      ok("a correction past the alert's cut is stored quietly: no edit, no Edit message");
    }
    // (g3) The same, but the TL;DR is corrected too: that shows, so the alert is edited.
    {
      const alert = await seedAlert({ content: [DATE, ...filler, wrong].join("\n") });
      const heldId = await seedHeld(alert);
      queueWork({ t: "correct", id: heldId }); await settle();
      assert.equal((await ev(alert.alertId)).summary, "Corrected summary");
      assert.equal((await editsOf(alert.alertId)).length, 1);
      assert.equal(world.heldEdits.length, 1);
      world.heldEdits.splice(0);
      ok("a correction past the cut that also fixes the TL;DR edits the alert");
    }

    // (h) Another job changes one of two alerts while Gemini is judging: nothing is written (all or
    //     nothing); the retry re-reads both and corrects both, the changed one from its fresh text. Each gets one note.
    {
      const alert = await seedAlert(), { key, alertId } = alert, laterId = `${key}@later`;
      await db.batch([
        db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, forum_verified, content, state, summary, alert_state, created_at)
          VALUES (?, ?, 'edit', 'Blue Post (US)', ?, ?, 'Kaivax', 1, ?, 'done', 'Stamina note.', 'sent', datetime('now', '-1 hour'))`)
          .bind(laterId, key, `${TITLE} (updated)`, alert.url, [MARKER, DATE, `[NEW] ${wrong}`].join("\n")),
        db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, '', '6200001', '100')").bind(laterId)
      ]);
      const heldId = await seedHeld(alert);
      world.correctionJudge = async input => {
        world.correctionJudge = null;
        await db.prepare("UPDATE events SET summary = 'Changed meanwhile.', content = content || ? WHERE id = ?").bind(`\n[NEW] ${other}`, laterId).run();
        return defaultCorrectionJudge(input);
      };
      queueWork({ t: "correct", id: heldId });
      assert.equal((await settle({ retries: false })).retried, 1, "retried");
      // This pass: nothing at all, not even for the alert that didn't change.
      assert.ok((await ev(alertId)).content.includes("15 health"), "the unchanged alert isn't corrected alone");
      assert.ok((await ev(laterId)).content.includes(`[NEW] ${wrong}`));
      assert.deepEqual([(await editsOf(alertId)).length, (await editsOf(laterId)).length], [0, 0], "no note or edit for either");
      assert.equal((await db.prepare("SELECT summary FROM events WHERE id = ?").bind(laterId).first()).summary, "Changed meanwhile.");
      assert.equal((await ev(heldId)).state, "held", "not closed until every alert is corrected");
      assert.deepEqual(Object.values(await db.prepare("SELECT state, claimed_at FROM corrections WHERE event_id = ?").bind(heldId).first()), ["pending", null]);
      assert.equal(world.heldEdits.length, 0);
      await settle(); // the retry
      assert.equal(world.heldEdits.length, 2);
      assert.ok((await ev(alertId)).content.includes("12 health"));
      const later = (await ev(laterId)).content;
      assert.ok(later.includes(`[NEW] ${right}`) && later.includes(other) && !later.includes("15 health"), "applied to the fresh text");
      assert.deepEqual([(await editsOf(alertId)).length, (await editsOf(laterId)).length], [1, 1]);
      assert.deepEqual(JSON.parse((await editsOf(alertId))[0].notes), [`${wrong} → ${right}`], "one note");
      assert.equal((await corr(heldId)).state, "done");
      assert.equal((await ev(heldId)).state, "done");
      world.heldEdits.splice(0);
      ok("an alert changed while Gemini judged: nothing is written; the retry corrects both, each noted once");
    }

    // (i) The thread's title is corrected to the date its notes show: the alert's title follows.
    {
      const wrongTitle = "WoW: Forever Hotfixes - December 2, 2026";
      const alert = await seedAlert({ title: wrongTitle });
      const heldId = await seedHeld(alert, { removed: [], added: [], oldTitle: wrongTitle, newTitle: TITLE });
      queueWork({ t: "correct", id: heldId }); await settle();
      assert.equal((await ev(alert.alertId)).title, TITLE);
      assert.equal((await doc(alert.key)).title, TITLE);
      assert.equal((await editsOf(alert.alertId)).length, 1);
      assert.deepEqual(Object.values(await db.prepare("SELECT state, classified_by FROM events WHERE id = ?").bind(heldId).first()), ["done", "correction"]);
      world.heldEdits.splice(0);
      ok("a corrected thread title retitles the alert and the document");
    }

    // (j) Gemini down: change A is pending, and a newer change B with an urgent line waits behind it.
    //     B goes out after GEMINI_WAIT_MIN, all lines marked; once Gemini is back, A then B correct the alert.
    {
      const alert = await seedAlert(), { alertId } = alert;
      const a = await seedHeld(alert, { minutesAgo: 20 });
      const b = await seedHeld(alert, { removed: [rested], added: [restedFixed, urgentLine] });
      world.geminiMode = "overloaded";
      const alerts0 = alerts().length;
      queueWork({ t: "correct", id: a }); queueWork({ t: "correct", id: b }); await settle({ retries: false });
      const waits = parked.splice(0).filter(p => p.body.id === b);
      assert.equal((await ev(b)).state, "held", "B waits for Gemini first");
      assert.equal(waits.length, 1, "B's urgent line is retried once its wait is over");
      await db.prepare("UPDATE corrections SET created_at = datetime('now', '-11 minutes') WHERE event_id = ?").bind(b).run();
      queueWork({ t: "correct", id: b }); await settle({ retries: false });
      assert.equal(parked.length, 0, "B's correction isn't retried: A queues it when done");
      const held = await ev(b);
      assert.equal(newLines(held.content).length, 2, "every added line stays marked");
      assert.equal(held.alert_state, "sent");
      assert.equal(alerts().length, alerts0 + 1, "the urgent line alerts after the wait");
      assert.equal(alerts().at(-1).embeds[0].title, `${TITLE} (updated)`);
      queueWork({ t: "correct", id: b }); await settle({ retries: false });
      parked.splice(0);
      assert.equal(alerts().length, alerts0 + 1, "released once");
      world.geminiMode = "ok";
      await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
      await db.prepare("UPDATE corrections SET nudged_at = datetime('now', '-21 minutes') WHERE event_id IN (?, ?)").bind(a, b).run();
      await poll(); await settle();
      assert.deepEqual([(await corr(a)).state, (await corr(b)).state], ["done", "done"]);
      const content = (await ev(alertId)).content;
      assert.ok(content.includes("12 health") && content.includes("10% faster"));
      assert.deepEqual(JSON.parse((await editsOf(alertId))[0].notes), [`${wrong} → ${right}`, `${rested} → ${restedFixed}`], "in order");
      assert.equal((await ev(b)).content, held.content, "the (updated) alert isn't corrected");
      assert.equal((await editsOf(b)).length, 0);
      world.heldEdits.splice(0);
      ok("Gemini down: an urgent change waiting behind another goes out after the wait; both correct in order later");
    }

    // (k) No alert left to correct (past 48 hours), with an urgent new line: it alerts as before.
    {
      const alert = await seedAlert({ deliveredHoursAgo: 49 });
      const heldId = await seedHeld(alert, { added: [right, urgentLine] });
      const alerts0 = alerts().length;
      queueWork({ t: "correct", id: heldId }); await settle();
      assert.equal((await corr(heldId)).state, "expired");
      const held = await ev(heldId);
      assert.deepEqual([held.state, held.alert_state, newLines(held.content).length], ["done", "sent", 2]);
      assert.equal(alerts().length, alerts0 + 1);
      ok("a change with an urgent line and no alert left to correct is released and alerts");
    }

    // (l) Gemini's answer leaves an alert out of its "alerts" list: the corrected alert keeps its TL;DR.
    {
      const alert = await seedAlert();
      const heldId = await seedHeld(alert);
      world.correctionJudge = input => ({ ...defaultCorrectionJudge(input), alerts: [] });
      queueWork({ t: "correct", id: heldId }); await settle();
      world.correctionJudge = null;
      const a = await ev(alert.alertId);
      assert.ok(a.content.includes("12 health"));
      assert.equal(a.summary, "Stamina gives 15 health.");
      world.heldEdits.splice(0);
      ok("an alert Gemini's answer leaves out is still corrected and keeps its TL;DR");
    }

    // (m) A run stalls on Gemini past its lease; another run reclaims the correction and finishes it.
    //     The stalled run's last bad answer then writes nothing: the correction stays done.
    {
      const alert = await seedAlert();
      const heldId = await seedHeld(alert);
      await db.prepare("UPDATE corrections SET attempts = ? WHERE event_id = ?").bind(2, heldId).run(); // its next bad answer gives up
      let phase = "stalled";
      world.correctionJudge = async input => {
        if (phase === "reclaimed") return defaultCorrectionJudge(input);
        if (phase === "stalled") {
          phase = "reclaimed";
          await db.prepare("UPDATE corrections SET claimed_at = datetime('now', '-4 minutes') WHERE event_id = ?").bind(heldId).run();
          const r = await worker.queue("forever-updates-work", [{ id: `m${++msgSeq}`, timestamp: new Date(), body: { t: "correct", id: heldId }, attempts: 1 }]);
          assert.equal(r.outcome, "ok");
          phase = "resumed";
        }
        return "garbage";
      };
      queueWork({ t: "correct", id: heldId }); await settle();
      world.correctionJudge = null;
      assert.deepEqual(await corr(heldId), { state: "done", attempts: 2 }, "the stalled run doesn't expire it");
      assert.ok((await ev(alert.alertId)).content.includes("12 health"));
      assert.equal((await editsOf(alert.alertId)).length, 1);
      world.heldEdits.splice(0);
      ok("a run that stalls past its lease writes nothing once another run has finished the correction");
    }

    // (n) B is blocked behind A (created in the same second: the older row goes first). B isn't
    //     retried; A queues it when done, without waiting for the sweeper.
    {
      const spirit = "- Spirit gives 3 mana.", spiritFixed = "- Spirit gives 2 mana.";
      const alert = await seedAlert({ content: [DATE, wrong, spirit, other].join("\n") }), { alertId } = alert;
      const a = await seedHeld(alert);
      const b = await seedHeld(alert, { removed: [spirit], added: [spiritFixed] });
      await db.prepare("UPDATE corrections SET created_at = datetime('now', '-1 minute') WHERE event_id IN (?, ?)").bind(a, b).run();
      queueWork({ t: "correct", id: b }); queueWork({ t: "correct", id: a });
      const stats = await settle({ retries: false });
      assert.equal(stats.retried, 0, "blocked: acknowledged, not retried");
      assert.deepEqual([(await corr(a)).state, (await corr(b)).state], ["done", "done"], "B ran once A was done");
      assert.deepEqual(JSON.parse((await editsOf(alertId))[0].notes), [`${wrong} → ${right}`, `${spirit} → ${spiritFixed}`], "in order");
      world.heldEdits.splice(0);
      ok("a correction blocked behind an older one is queued by it when it finishes");
    }

    // (o) A post copied by two dated alerts (Dec 1 and Dec 2 forum replies) that both say the same
    //     Mage line; Blizzard corrects the Dec 2 one. Only the Dec 2 alert changes.
    {
      const mage = ["**Mage**", "- Damage increased by 5%."];
      const d1 = await seedAlert({ content: ["**December 1, 2026**", ...mage].join("\n"), title: "WoW: Forever Hotfixes - December 1, 2026" });
      const d2 = await seedAlert({ content: ["**December 2, 2026**", ...mage].join("\n"), title: "WoW: Forever Hotfixes - December 2, 2026" });
      const key = `post:us:corr-${++seq}`, heldId = `${key}@h`, url = "https://news.blizzard.com/en-us/article/9/x";
      const changed = l => JSON.stringify([{ line: l, section: "**Mage**", day: "December 2, 2026" }]);
      const copy = (id, of) => db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, forum_verified, content, state, duplicate_of, created_at)
        VALUES (?, ?, 'edit', 'Blizzard News', 'Hotfixes', ?, 'Blizzard', 0, 'x', 'duplicate', ?, datetime('now', '-1 hour'))`).bind(id, key, url, of);
      await db.batch([
        db.prepare(`INSERT INTO documents (key, kind, region, source, url, title, author, body, status) VALUES (?, 'news', NULL, 'Blizzard News', ?, 'Hotfixes', 'Blizzard', 'x', 'ok')`).bind(key, url),
        copy(`${key}@a`, d1.alertId), copy(`${key}@b`, d2.alertId),
        db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, forum_verified, content, state)
          VALUES (?, ?, 'edit', 'Blizzard News', 'Hotfixes (updated)', ?, 'Blizzard', 0, ?, 'held')`).bind(heldId, key, url, `${MARKER}\n**December 2, 2026**\n**Mage**\n[NEW] - Damage increased by 6%.`),
        db.prepare("INSERT INTO corrections (event_id, doc_key, added, removed) VALUES (?, ?, ?, ?)")
          .bind(heldId, key, changed("- Damage increased by 6%."), changed("- Damage increased by 5%."))
      ]);
      queueWork({ t: "correct", id: heldId }); await settle();
      assert.equal((await corr(heldId)).state, "done");
      assert.ok((await ev(d1.alertId)).content.includes("5%"), "the Dec 1 alert keeps its own line");
      assert.ok((await ev(d2.alertId)).content.includes("6%"));
      assert.deepEqual([(await editsOf(d1.alertId)).length, (await editsOf(d2.alertId)).length], [0, 1], "one edit, for Dec 2");
      world.heldEdits.splice(0);
      ok("a correction to one day's notes never edits another day's alert of the same line");
    }

    // (p) Gemini gives no usable answer, but this run's lease was taken meanwhile (it stalled; another
    //     run finished the correction): it isn't retried.
    {
      const alert = await seedAlert();
      const heldId = await seedHeld(alert);
      let phase = "stalled";
      world.correctionJudge = async input => {
        if (phase === "reclaimed") return defaultCorrectionJudge(input);
        if (phase === "stalled") {
          phase = "reclaimed";
          await db.prepare("UPDATE corrections SET claimed_at = datetime('now', '-4 minutes') WHERE event_id = ?").bind(heldId).run();
          await worker.queue("forever-updates-work", [{ id: `m${++msgSeq}`, timestamp: new Date(), body: { t: "correct", id: heldId }, attempts: 1 }]);
          phase = "resumed";
        }
        return "garbage";
      };
      queueWork({ t: "correct", id: heldId });
      const stats = await settle({ retries: false });
      world.correctionJudge = null;
      assert.equal(stats.retried, 0, "a lost lease: no retry");
      assert.deepEqual(await corr(heldId), { state: "done", attempts: 0 });
      world.heldEdits.splice(0);
      ok("a run that lost its lease while Gemini failed isn't retried");
    }

    await db.batch(["documents", "corrections"].map(t => db.prepare(`DELETE FROM ${t} WHERE ${t === "documents" ? "key" : "doc_key"} LIKE 'post:us:corr-%'`))
      .concat(["alert_messages", "alert_edits"].map(t => db.prepare(`DELETE FROM ${t} WHERE alert_id LIKE 'post:us:corr-%'`)),
        db.prepare("DELETE FROM events WHERE doc_key LIKE 'post:us:corr-%'")));
  }

  // 3m. The real poll notices changes to alerted posts: each is probed every 15 minutes for 48 hours,
  //     and its changes are held for correction (3l) instead of alerting as new.
  {
    const DEC1 = "WoW: Forever Hotfixes - December 1, 2026", DEC2 = "WoW: Forever Hotfixes - December 2, 2026";
    const DEC3 = "WoW: Forever Hotfixes - December 3, 2026";
    const notices = () => world.discord.filter(m => m.content?.startsWith("✏️ **Edit:**"));
    const ownerNotices = () => world.discord.filter((m, i) => world.discordTo[i] === "1" && m.content?.startsWith("✏️ **Edit:**")).length;
    const alertOf = async key => db.prepare("SELECT e.id, e.title, m.message_id FROM events e JOIN alert_messages m ON m.alert_id = e.id AND m.webhook_id = '' WHERE e.doc_key = ? ORDER BY e.created_at LIMIT 1").bind(key).first();
    const setPost = (p, lines) => { world.posts[`us:${p.id}`].cooked = lines.map(l => `<p>${l}</p>`).join(""); };
    const checkedAgo = (key, minutes) => db.prepare("UPDATE documents SET checked_at = datetime('now', ?) WHERE key = ?").bind(`-${minutes} minutes`, key).run();
    const corrOf = async key => (await db.prepare("SELECT * FROM corrections WHERE doc_key = ?").bind(key).all()).results;
    const sendDue = async () => {
      await db.prepare("UPDATE alert_edits SET due_at = datetime('now', '-1 minute') WHERE state = 'pending'").run();
      releaseHeldEdits(); await settle();
    };
    const fresh = async post => { world.usTracker = [...world.usTracker, post]; await poll(); await settle(); return `post:us:${post.id}`; };
    const keys = [];

    // (a) The Dec 1 shape: a hotfix reply (post #17, not watched by tier) alerts; Blizzard changes "15" to "12".
    const hot = forumPost({ region: "us", categoryId: 348, title: DEC1, topicId: 7300, postNumber: 17,
      text: ["<b>December 1, 2026</b>", "Realms restart for emergency maintenance at 3 PM today.", "- Stamina gives 15 health."].join("\n") });
    const hotKey = await fresh(hot); keys.push(hotKey);
    const hotAlert = await alertOf(hotKey), ownerMid = hotAlert?.message_id;
    assert.ok(ownerMid, "the reply alerted");
    assert.equal((await doc(hotKey)).watch_tier, 0);
    assert.equal((await doc(hotKey)).listing_title, DEC1, "a fresh document keeps its listing title");
    setPost(hot, ["<b>December 1, 2026</b>", "Realms restart for emergency maintenance at 3 PM today.", "- Stamina gives 12 health."]);
    const fetched = () => world.fetches[`post:${hotKey.slice(5)}`];
    const f0 = fetched();
    await poll(); await settle();
    assert.equal(fetched(), f0, "not probed again within 15 minutes");
    await checkedAgo(hotKey, 16);
    const noticesBefore = notices().length;
    await poll(); await settle();
    const [held] = await events(`doc_key = '${hotKey}' AND kind = 'edit'`);
    assert.ok(held, "a change is recorded");
    assert.deepEqual([held.state, held.classified_by, held.title], ["done", "correction", `${DEC1} (updated)`]);
    const [c] = await corrOf(hotKey);
    assert.deepEqual([c.event_id, c.state, JSON.parse(c.removed).map(l => l.line), JSON.parse(c.added).map(l => l.line)],
      [held.id, "done", ["\\- Stamina gives 15 health."], ["\\- Stamina gives 12 health."]]); // as postText escapes them
    assert.ok((await events(`id = '${hotAlert.id}'`))[0].content.includes("12 health"), "the alert's text is corrected");
    await sendDue();
    assert.equal(world.discordEdits.filter(e => e.mid === ownerMid).length, 1);
    assert.equal(world.discord.filter(m => m.content?.startsWith("✏️ **Edit:**")).length, noticesBefore + 1);
    ok("an alerted hotfix reply is probed after 15 minutes; its corrected number edits the alert, with one Edit message");

    // (f) A new note in the same post is released as a forum post's "(updated)" alert.
    const alertsF = alerts().length;
    setPost(hot, ["<b>December 1, 2026</b>", "Realms restart for emergency maintenance at 3 PM today.", "- Stamina gives 12 health.", "Oceanic realms will also go offline for emergency maintenance at 5 PM."]);
    await checkedAgo(hotKey, 16);
    await poll(); await settle();
    assert.equal(alerts().length, alertsF + 1);
    assert.equal(alerts().at(-1).embeds[0].title, `${DEC1} (updated)`);
    ok("a new note in an alerted forum post alerts as (updated)");

    // (b) The same correction in the US and the EU copy: one Edit message in the owner's channel.
    const crossText = ["<b>November 30, 2026</b>", "Realms restart for emergency maintenance tonight.", "- Agility gives 15 armor."];
    const usC = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Hotfixes - November 30, 2026", text: crossText.join("\n"), topicId: 7301, postNumber: 5 });
    const euC = forumPost({ region: "eu", categoryId: 360, title: "WoW: Forever Hotfixes - November 30, 2026", text: crossText.join("\n"), author: "Linxy", topicId: 7401, postNumber: 3 });
    world.euTracker = [...world.euTracker, euC];
    const usKey = await fresh(usC), euKey = `post:eu:${euC.id}`; keys.push(usKey, euKey);
    assert.equal((await events(`doc_key = '${euKey}'`))[0].state, "duplicate");
    const usMid = (await alertOf(usKey)).message_id;
    world.posts[`us:${usC.id}`].cooked = world.posts[`eu:${euC.id}`].cooked = [...crossText.slice(0, 2), "- Agility gives 12 armor."].map(l => `<p>${l}</p>`).join("");
    await checkedAgo(usKey, 16); await checkedAgo(euKey, 16);
    const owner0 = ownerNotices();
    await poll(); await settle();
    const crossEdits = await events(`doc_key IN ('${usKey}', '${euKey}') AND kind = 'edit'`);
    assert.deepEqual(crossEdits.map(e => [e.state, e.classified_by]), [["done", "correction"], ["done", "correction"]], "each copy's change is judged");
    assert.equal((await corrOf(usKey)).length + (await corrOf(euKey)).length, 2, "the second finds the alert already corrected");
    await sendDue();
    assert.equal(ownerNotices(), owner0 + 1, "one Edit message");
    assert.equal(world.discordEdits.filter(e => e.mid === usMid).length, 1);
    ok("the same correction in the US and EU copies: one Edit message");

    // (c) The thread is renamed "December 3" while its Dec 1 alert is 20 hours old: no edit.
    const ren = forumPost({ region: "us", categoryId: 348, title: DEC2, topicId: 7302, postNumber: 9,
      text: ["<b>December 1, 2026</b>", "Realms restart for emergency maintenance at noon.", "- Spirit gives 3 mana."].join("\n") });
    const renKey = await fresh(ren); keys.push(renKey);
    const renAlert = await alertOf(renKey);
    assert.deepEqual([renAlert.title, (await doc(renKey)).listing_title], [DEC1, DEC2]);
    await db.prepare("UPDATE alert_messages SET created_at = datetime('now', '-20 hours') WHERE alert_id = ?").bind(renAlert.id).run();
    ren.title = DEC3;
    const editsC = world.discordEdits.length, noticesC = notices().length, gemC = world.geminiCalls.length;
    await poll(); await settle();
    assert.equal((await events(`doc_key = '${renKey}' AND id LIKE '%@title:%'`)).length, 0, "a rename to a later day isn't held");
    assert.equal((await corrOf(renKey)).length, 0);
    assert.equal(world.geminiCalls.length, gemC, "no Gemini call");
    assert.equal((await doc(renKey)).listing_title, DEC3);
    assert.equal((await doc(renKey)).title, DEC1);
    assert.equal((await alertOf(renKey)).title, DEC1);
    // Renamed again, without a date: held and judged; not a correction, so nothing is edited.
    const noDate = "WoW: Forever Hotfixes and Known Issues";
    ren.title = noDate;
    await poll(); await settle();
    const [titleEv] = await events(`doc_key = '${renKey}' AND id LIKE '%@title:%'`);
    assert.deepEqual([titleEv?.state, titleEv?.classified_by], ["done", "correction"], "the title change was held and judged");
    const [tc] = await corrOf(renKey);
    assert.deepEqual([tc.old_title, tc.new_title, tc.added, tc.removed, tc.state], [DEC1, noDate, "[]", "[]", "done"]);
    assert.equal((await alertOf(renKey)).title, DEC1);
    releaseHeldEdits(); await settle();
    assert.deepEqual([world.discordEdits.length, notices().length], [editsC, noticesC], "no edit, no Edit message");
    await poll(); await settle();
    assert.equal((await events(`doc_key = '${renKey}' AND id LIKE '%@title:%'`)).length, 1, "the same title isn't a change again");
    ok("a hotfix thread renamed for a later day isn't held; another rename is judged and edits nothing");

    // (d) A title correction ("December 2" → "December 1", as the post's notes say): the alert's title is edited.
    const fix = forumPost({ region: "us", categoryId: 348, title: DEC2, topicId: 7303, postNumber: 4,
      text: ["Hotfixes for December 1, 2026 are live.", "Realms restart for emergency maintenance at 6 PM.", "- Strength gives 2 attack power."].join("\n") });
    const fixKey = await fresh(fix); keys.push(fixKey);
    const fixAlert = await alertOf(fixKey);
    assert.equal(fixAlert.title, DEC2);
    fix.title = DEC1;
    await poll(); await settle();
    assert.equal((await alertOf(fixKey)).title, DEC1);
    assert.equal((await doc(fixKey)).title, DEC1);
    await sendDue();
    const fixEdit = world.discordEdits.filter(e => e.mid === fixAlert.message_id);
    assert.equal(fixEdit.length, 1);
    assert.equal(fixEdit[0].body.embeds[0].title, DEC1);
    ok("a corrected thread title edits the alert's title");

    // (e) 49 hours after the alert, a change is handled as before: no alert probe, no held event.
    const late = forumPost({ region: "us", categoryId: 348, title: "Realm maintenance notes", topicId: 7304, postNumber: 6,
      text: ["Realms restart for emergency maintenance at 7 PM.", "- Stamina gives 15 health."].join("\n") });
    const lateKey = await fresh(late); keys.push(lateKey);
    const lateAlert = await alertOf(lateKey);
    await db.prepare("UPDATE alert_messages SET created_at = datetime('now', '-49 hours') WHERE alert_id = ?").bind(lateAlert.id).run();
    setPost(late, ["Realms restart for emergency maintenance at 7 PM.", "- Stamina gives 12 health.", "Realms will restart again tomorrow at 7 PM for more emergency maintenance."]);
    await checkedAgo(lateKey, 24 * 60);
    const lateFetches = world.fetches[`post:${lateKey.slice(5)}`];
    await poll(); await settle();
    assert.equal(world.fetches[`post:${lateKey.slice(5)}`], lateFetches, "no alert probe");
    await db.prepare("UPDATE documents SET watch_tier = 2, watch_until = datetime('now', '+1 day') WHERE key = ?").bind(lateKey).run();
    await poll(); await settle();
    const [lateEdit] = await events(`doc_key = '${lateKey}' AND kind = 'edit'`);
    assert.ok(lateEdit, "the tier probe finds the change");
    assert.ok(lateEdit.state === "done" && lateEdit.classified_by !== "correction", "classified, not held");
    assert.equal((await corrOf(lateKey)).length, 0);
    ok("49 hours after an alert, a change is handled as before");

    // (g) 5 recent alerts and 5 tier watches due: never more than 6 probes, the alerts' 4 first.
    const gKeys = Array.from({ length: 10 }, (_, i) => `post:us:${7600 + i}`);
    gKeys.forEach((k, i) => { world.posts[`us:${7600 + i}`] = { id: 7600 + i, cooked: "<p>Unchanged.</p>", username: "Kaivax" }; });
    await db.batch(gKeys.flatMap((k, i) => [
      db.prepare(`INSERT INTO documents (key, kind, region, source, url, title, author, body, status, watch_tier, watch_until, checked_at)
        VALUES (?, 'post', 'us', 'Blue Post (US)', 'https://x', 'T', 'Kaivax', 'Unchanged.', 'ok', ?, datetime('now', '+1 day'), datetime('now', '-1 day'))`).bind(k, i < 5 ? 0 : 2),
      ...(i < 5 ? [
        db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, alert_state) VALUES (?, ?, 'new', 's', 'T', 'u', 'a', 'x', 'done', 'sent')`).bind(`${k}@new`, k),
        db.prepare("INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id) VALUES (?, '', ?, '100')").bind(`${k}@new`, String(7_000_000 + i))
      ] : [])
    ]));
    const before = { ...world.fetches };
    await poll();
    const delta = k => (world.fetches[k] ?? 0) - (before[k] ?? 0);
    const total = Object.keys(world.fetches).reduce((n, k) => n + delta(k), 0);
    assert.equal(total, 6, "probes per run are capped");
    assert.equal(gKeys.slice(0, 5).reduce((n, k) => n + delta(k), 0), 4, "alerted posts' probes come first");
    await db.batch([
      db.prepare(`DELETE FROM alert_messages WHERE alert_id IN (${gKeys.map(() => "?").join(",")})`).bind(...gKeys.map(k => `${k}@new`)),
      db.prepare(`DELETE FROM events WHERE doc_key IN (${gKeys.map(() => "?").join(",")})`).bind(...gKeys),
      db.prepare(`DELETE FROM documents WHERE key IN (${gKeys.map(() => "?").join(",")})`).bind(...gKeys)
    ]);
    await settle();
    ok("probes per run stay at 6, alerted posts first");

    // (h) The day's hotfix notes as a forum reply and in the news article rotated to them (the old
    //     day's notes removed), while the article's first-day alert can still be edited: one alert,
    //     whichever comes first (2026-11-25).
    for (const [id, order] of [[41, "forum first"], [42, "article first"]]) {
      const T1 = "WoW: Forever Hotfixes - December 1, 2026", T2 = "WoW: Forever Hotfixes - December 2, 2026";
      const tag = id === 41 ? "Kalimdor" : "Northrend";
      const day1 = [`Fixed ${tag} realms going offline after a long login queue for some players.`, `Fixed a bug where ${tag} flight paths skipped their final stop for all players.`, `Fixed an issue where ${tag} vendors sold reagents at the wrong price today.`];
      const day2 = [`Fixed ${tag} realms going offline again during the evening login queue.`, `Fixed a bug where ${tag} quest givers did not appear for some low-level players.`, `Fixed an issue where ${tag} mail arrived without its attached items for players.`];
      world.articles[id] = articlePage(["<b>December 1, 2026</b>", ...day1]);
      world.newsHtml += newsCard(id, T1, "Hotfixes");
      await poll(); await settle();
      const art = `news:${id}`;
      assert.ok(await alertOf(art), "the article's first day alerted");
      const alerts0 = alerts().length;
      const reply = forumPost({ region: "us", categoryId: 348, title: T2, topicId: 7700 + id, postNumber: 12, text: ["<b>December 2, 2026</b>", ...day2].join("\n") });
      const replyKey = `post:us:${reply.id}`;
      keys.push(art, replyKey);
      const rotate = async () => {
        world.articles[id] = articlePage(["<b>December 2, 2026</b>", ...day2]);
        world.newsHtml = world.newsHtml.replace(newsCard(id, T1, "Hotfixes"), newsCard(id, T2, "Hotfixes"));
        await checkedAgo(art, 16);
        await poll();
      };
      const change = async () => (await events(`doc_key = '${art}' AND kind = 'edit'`))[0];
      if (order === "forum first") {
        await fresh(reply);
        await rotate(); await settle();
        assert.equal((await change()).state, "duplicate", "the article's change is the reply's duplicate");
        assert.equal((await corrOf(art)).length, 0);
      } else {
        // The default judge pairs "**December 1, 2026**" with "**December 2, 2026**" (equal but for
        // digits) and deletes yesterday's unpaired lines: another day's date is never a correction and
        // a rotated-out day is never deleted, so yesterday's alert is left alone.
        const yesterday = await events(`doc_key = '${art}' AND kind = 'new'`);
        await rotate(); await settle({ maxRounds: 1 }); // fetched and held; its correct job is kept back
        const drained = await (await fakes.fetch("http://fakes/drain")).json();
        const correct = drained.work.filter(m => m.body.t === "correct");
        injected.push(...drained.work.filter(m => m.body.t !== "correct")); heldClassify.push(...drained.classify);
        assert.deepEqual([(await change()).state, correct.length], ["held", 1]);
        await fresh(reply);
        assert.equal(alerts().length, alerts0 + 1, "the reply alerts while the article's change is held");
        const gem0 = world.geminiCalls.length;
        injected.push(...correct); await settle();
        assert.ok(world.geminiCalls.slice(gem0).some(p => p.startsWith("Judge these changes.") && p.includes('day="December 2, 2026"')), "Gemini was asked, with each line's day");
        assert.deepEqual((await events(`doc_key = '${art}' AND kind = 'new'`)).map(e => [e.title, e.content]), yesterday.map(e => [e.title, e.content]), "yesterday's alert is unchanged");
        assert.equal(await db.prepare("SELECT 1 FROM alert_edits WHERE alert_id = ?").bind(yesterday[0].id).first(), null, "no edit");
        const released = await change();
        assert.deepEqual([released.state, released.duplicate_of], ["duplicate", (await events(`doc_key = '${replyKey}'`))[0].id], "released as the reply's duplicate");
      }
      assert.equal(alerts().length, alerts0 + 1, `${order}: one alert`);
      ok(`the day's hotfix notes in a forum reply and the rotated news article alert once (${order})`);
    }

    // (i) The article adds the day's 3 notes and corrects a number; the forum reply has only the 3
    //     notes. The released change is matched on its new notes alone: one alert, either order.
    for (const [id, order] of [[43, "forum first"], [44, "article first"]]) {
      const T = "WoW: Forever Hotfixes - December 2, 2026";
      const tag = id === 43 ? "Outland" : "Pandaria";
      const opening = `Fixed ${tag} realms going offline after a long login queue for some players.`;
      const pets = `${tag} pets now deal 5% more damage.`, petsFixed = `${tag} pets now deal 6% more damage.`;
      const notes = [`Fixed WoW: Forever ${tag} realms going offline again during the evening login queue.`,
        `Fixed a bug in WoW: Forever where ${tag} quest givers did not appear for some players.`,
        `Fixed an issue in WoW: Forever where ${tag} mail arrived without its attached items.`];
      world.articles[id] = articlePage(["<b>December 2, 2026</b>", opening, pets]);
      world.newsHtml += newsCard(id, T, "Hotfixes");
      await poll(); await settle();
      const art = `news:${id}`;
      assert.ok(await alertOf(art), "the article alerted");
      const alerts0 = alerts().length;
      const reply = forumPost({ region: "us", categoryId: 348, title: T, topicId: 7800 + id, postNumber: 14, text: notes.join("\n") });
      keys.push(art, `post:us:${reply.id}`);
      const update = async () => {
        world.articles[id] = articlePage(["<b>December 2, 2026</b>", opening, petsFixed, ...notes]);
        await checkedAgo(art, 16);
        await poll(); await settle();
      };
      if (order === "forum first") { await fresh(reply); await update(); }
      else { await update(); await fresh(reply); }
      const change = (await events(`doc_key = '${art}' AND kind = 'edit'`))[0];
      assert.equal((await corrOf(art))[0]?.state, "done", "the article's change was judged");
      assert.ok(order === "forum first" ? change.state === "duplicate" : (await events(`doc_key = 'post:us:${reply.id}'`))[0].state === "duplicate");
      assert.equal(alerts().length, alerts0 + 1, `${order}: one alert`);
      world.heldEdits.splice(0);
      ok(`new notes beside a correction match a forum copy of just those notes: one alert (${order})`);
    }

    // (j) A news article's title corrected ("December 2" → "December 1", as its notes say). The poller
    //     stores the new title first; Gemini is still asked with the old one, and the alert's title follows.
    {
      const id = 45, T2 = "WoW: Forever Hotfixes - December 2, 2026", T1 = "WoW: Forever Hotfixes - December 1, 2026";
      world.articles[id] = articlePage(["<b>December 1, 2026</b>", "Fixed Hyjal realms going offline after a long login queue for some players.",
        "Fixed a bug where Hyjal flight paths skipped their final stop for all players.", "Fixed an issue where Hyjal vendors sold reagents at the wrong price today."]);
      world.newsHtml += newsCard(id, T2, "Hotfixes");
      await poll(); await settle();
      const art = `news:${id}`; keys.push(art);
      const before = await alertOf(art);
      assert.equal(before.title, T2);
      world.newsHtml = world.newsHtml.replace(newsCard(id, T2, "Hotfixes"), newsCard(id, T1, "Hotfixes"));
      const gem0 = world.geminiCalls.length;
      await poll(); await settle();
      const asked = world.geminiCalls.slice(gem0).find(p => p.startsWith("Judge these changes."));
      assert.deepEqual(asked?.split("\n").slice(1, 3), [`<title>${T2}</title>`, `<new_title>${T1}</new_title>`], "asked with the title as it was");
      assert.equal((await alertOf(art)).title, T1);
      await sendDue();
      assert.equal(world.discordEdits.filter(e => e.mid === before.message_id).at(-1)?.body.embeds[0].title, T1);
      ok("a news article's corrected title: Gemini sees the old and new titles, and the alert's title is edited");
    }

    // Keeps the digest tests' counts.
    await db.prepare(`UPDATE events SET digest_state = 'sent' WHERE digest_state = 'queued' AND doc_key IN (${keys.map(() => "?").join(",")})`).bind(...keys).run();
  }

  // 4. Article page fails once → retried (not classified from its teaser), then classified in full.
  world.newsHtml += newsCard(5, "Class Tuning Incoming", "Changes arrive next week");
  world.articles["5"] = articlePage(["WoW: Forever class tuning: Paladin Seal of Command damage increased by 10% on November 10."]);
  world.articleFail["5"] = 1;
  await poll();
  s = await settle({ retries: false });
  assert.equal(s.retried, 1);
  assert.equal((await events("doc_key = 'news:5'")).length, 0, "no event from the teaser");
  s = await settle();
  const tuning = (await events("doc_key = 'news:5'"))[0];
  assert.ok(tuning.content.includes("Seal of Command"));
  assert.equal(tuning.relevant, 1);
  assert.equal((await doc("news:5")).watch_tier, 1, "relevant operational article promoted to the watch list");
  ok("failed article fetch is retried, then classified from the full page; operational article watched");

  // 5. Discord down for a critical alert → retried via the work queue, delivered once.
  const outage = forumPost({ region: "us", categoryId: 348, title: "Realms offline", text: "Emergency maintenance in progress.", topicId: 6003, postNumber: 3 });
  world.usTracker = [...world.usTracker, outage];
  world.discordFailNext = 1;
  let before = alerts().length;
  await poll();
  await settle();
  assert.equal(alerts().length, before + 1);
  assert.equal((await events(`doc_key = 'post:us:${outage.id}'`))[0].alert_state, "sent");
  ok("Discord failure on a critical alert is retried and delivered exactly once");

  // 5b. Main Gemini model overloaded (503, seen for hours on 2026-10-28) → the backup Gemini model
  //     classifies the same full text at once, not Workers AI with an excerpt. The main model is
  //     paused briefly, so the next batches don't wait on it first.
  world.geminiModelMode["gemini-3.5-flash-lite"] = "overloaded";
  const busy1 = forumPost({ region: "us", categoryId: 348, title: "Realm restart tonight", text: `Normal realms restart at 03:00 for maintenance. ${"Details. ".repeat(900)}End of the long post.`, topicId: 6010, postNumber: 2 });
  world.usTracker = [...world.usTracker, busy1];
  let models0 = world.geminiModels.length;
  const ai0b = (await ai()).calls;
  await poll(); await settle();
  assert.deepEqual(world.geminiModels.slice(models0), ["gemini-3.5-flash-lite", "gemini-3.6-flash"], "main model first, then the backup");
  assert.ok(world.geminiCalls.at(-1).includes("End of the long post."), "the backup gets the full text (Workers AI would get 6,000 chars)");
  const b1 = (await events(`doc_key = 'post:us:${busy1.id}'`))[0];
  assert.deepEqual([b1.classified_by, b1.critical], ["gemini-backup", 1]);
  assert.equal((await ai()).calls, ai0b, "Workers AI not needed");
  const busy2 = forumPost({ region: "us", categoryId: 348, title: "Thanks for the patience", text: "Appreciate everyone!", topicId: 6011, postNumber: 3 });
  world.usTracker = [...world.usTracker, busy2];
  models0 = world.geminiModels.length;
  await poll(); await settle();
  assert.deepEqual(world.geminiModels.slice(models0), ["gemini-3.6-flash"], "paused main model is skipped");
  const gemini5b = (await call("/status")).body.models.gemini;
  assert.deepEqual(gemini5b.map(m => [m.role, m.model, m.thinking]), [["main", "gemini-3.5-flash-lite", "high"], ["backup", "gemini-3.6-flash", "low"]]);
  const pausedUntil = gemini5b[0].pausedUntil;
  assert.ok(pausedUntil && !gemini5b[1].pausedUntil, "/status shows the main model's pause");
  assert.ok(await db.prepare("SELECT 1 FROM kv WHERE key = 'pause:gemini:gemini-3.5-flash-lite'").first(), "the pause is stored for the model, not its role");
  assert.ok((await call("/status")).body.today["failed:gemini-3.5-flash-lite"] >= 1, "failed calls are counted (they use daily quota too)");
  // A short pause (LLM_PAUSE_OVERLOAD_MIN = 3), so items waiting for Gemini get it back within their wait.
  const pauseLeft = Date.parse(pausedUntil) - Date.now();
  assert.ok(pauseLeft > 2 * 60_000 && pauseLeft <= 3 * 60_000, `paused for about 3 minutes (${pauseLeft} ms left)`);
  delete world.geminiModelMode["gemini-3.5-flash-lite"];
  await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
  ok("main Gemini model overloaded: the backup Gemini model classifies the full text; the main model is paused briefly");

  // 5b2. The main model answers but leaves an item out: only that item goes to the backup Gemini
  //      model (not Workers AI with an excerpt).
  world.geminiModelMode["gemini-3.5-flash-lite"] = "dropLast";
  const part1 = forumPost({ region: "us", categoryId: 348, title: "Realm restart at noon", text: "Realms restart at noon for maintenance.", topicId: 6012, postNumber: 2 });
  const part2 = forumPost({ region: "us", categoryId: 348, title: "Thanks for the reports", text: "Appreciate the reports!", topicId: 6013, postNumber: 2 });
  world.usTracker = [...world.usTracker, part1, part2];
  models0 = world.geminiModels.length;
  const ai0p = (await ai()).calls;
  await poll(); await settle();
  assert.deepEqual(world.geminiModels.slice(models0), ["gemini-3.5-flash-lite", "gemini-3.6-flash"]);
  assert.equal(world.geminiCalls.at(-1).match(/<item /g).length, 1, "the backup gets only the item left out");
  const byPart = (await events(`doc_key IN ('post:us:${part1.id}', 'post:us:${part2.id}')`)).map(e => e.classified_by).sort();
  assert.deepEqual(byPart, ["gemini", "gemini-backup"]);
  assert.equal((await ai()).calls, ai0p, "Workers AI not needed");
  delete world.geminiModelMode["gemini-3.5-flash-lite"];
  // Out of the digest scenario's way (its message has a size budget).
  await db.prepare(`UPDATE events SET digest_state = 'sent' WHERE doc_key IN ('post:us:${part1.id}', 'post:us:${part2.id}') AND digest_state = 'queued'`).run();
  ok("main Gemini model leaves an item out: only that item goes to the backup Gemini model");

  // 5c. BOTH Gemini models overloaded (503 spike, 2026-11-10): a new item waits for Gemini (re-queued
  //     for when the pause ends) instead of going to Workers AI; once Gemini is back, Gemini classifies
  //     it. An item older than GEMINI_WAIT_MIN goes to Workers AI as before.
  world.geminiMode = "overloaded";
  const spike = forumPost({ region: "us", categoryId: 348, title: "Zone population lowered", text: "Earlier today we lowered zone populations.", topicId: 6012, postNumber: 2 });
  world.usTracker = [...world.usTracker, spike];
  const ai5c = (await ai()).calls;
  await poll();
  s = await settle({ retries: false });
  const spikeId = `post:us:${spike.id}`;
  let sp = (await events(`doc_key = '${spikeId}'`))[0];
  assert.equal(sp.state, "pending", "waits for Gemini");
  assert.equal(sp.classify_attempts, 0, "waiting isn't a failed attempt");
  assert.equal((await ai()).calls, ai5c, "Workers AI not used during the spike");
  assert.equal(parked.length, 1, "re-queued");
  // An urgent-looking Blue Post doesn't wait (it would alert on keywords if no model were up at all).
  const urgent5c = forumPost({ region: "us", categoryId: 348, title: "Login queue status", text: "Login queues are long on PvP realms; adding capacity.", topicId: 6014, postNumber: 2 });
  world.usTracker = [...world.usTracker, urgent5c];
  await poll();
  await settle({ retries: false });
  assert.equal((await events(`doc_key = 'post:us:${urgent5c.id}'`))[0].classified_by, "workers-ai", "urgent post: Workers AI at once");
  world.geminiMode = "ok";
  await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run(); // the 3-minute pause has passed
  await settle();
  sp = (await events(`doc_key = '${spikeId}'`))[0];
  assert.deepEqual([sp.state, sp.classified_by], ["done", "gemini"], "Gemini classifies it once it's back");
  // A longer outage: still overloaded when the short pause ends, so each model is paused longer (fewer
  // failed calls using quota), which is past the wait: the retry goes to Workers AI.
  world.geminiMode = "overloaded";
  const late = forumPost({ region: "us", categoryId: 348, title: "Campfire feedback", text: "Thanks for all the campfire stories.", topicId: 6013, postNumber: 2 });
  world.usTracker = [...world.usTracker, late];
  await poll();
  await settle({ retries: false });
  assert.equal((await events(`doc_key = 'post:us:${late.id}'`))[0].state, "pending");
  await db.prepare("UPDATE kv SET value = ? WHERE key LIKE 'pause:gemini:%'").bind(new Date(Date.now() - 60_000).toISOString()).run(); // the 3 minutes passed
  const gem5c = world.geminiModels.length;
  await settle();
  assert.equal(world.geminiModels.length, gem5c + 2, "both models tried again after the short pause");
  assert.equal((await events(`doc_key = 'post:us:${late.id}'`))[0].classified_by, "workers-ai", "still down: Workers AI classifies it");
  const longPause = Date.parse((await db.prepare("SELECT value FROM kv WHERE key = 'pause:gemini:gemini-3.5-flash-lite'").first()).value) - Date.now();
  assert.ok(longPause > 9 * 60_000, `overloaded again right after a pause: paused 10 minutes (${longPause} ms left)`);
  world.geminiMode = "ok";
  await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
  // Out of the later digest tests' way (test 12 expects only its own items).
  await db.prepare("UPDATE events SET digest_state = 'sent' WHERE digest_state = 'queued' AND doc_key IN (?, ?, ?)").bind(spikeId, `post:us:${late.id}`, `post:us:${urgent5c.id}`).run();
  ok("both Gemini models in a 503 spike: a new item waits for Gemini; in a longer outage the pause grows and Workers AI classifies it");

  // 5d. Blizzard renames a news article (its slug changes): the stored URL follows the listing, and the
  //     article isn't treated as new.
  const before5d = (await events("doc_key = 'news:2'")).length;
  world.newsHtml = world.newsHtml.replace('href="/en-us/article/2/x"', 'href="/en-us/article/2/hotfixes-renamed"');
  await poll(); await settle();
  assert.equal((await doc("news:2")).url, "https://news.blizzard.com/en-us/article/2/hotfixes-renamed");
  assert.equal((await events("doc_key = 'news:2'")).length, before5d, "a rename alone is no new event");
  // An article without an alert to edit remembers its new listing title too (nothing is held for it).
  world.newsHtml = world.newsHtml.replace(newsCard(32, "Hotfixes: November 11, 2026", "Hotfixes"), newsCard(32, "Hotfixes: November 12, 2026", "Hotfixes"));
  await poll(); await settle();
  assert.equal((await doc("news:32")).listing_title, "Hotfixes: November 12, 2026");
  assert.equal((await events("doc_key = 'news:32' AND id LIKE '%@title:%'")).length, 0);
  ok("a renamed news article: its stored URL and listing title follow the listing");

  // 6. Both Gemini models out of daily quota → Workers AI takes over, and both are paused (not called again).
  world.geminiMode = "daily";
  const q1 = forumPost({ region: "us", categoryId: 348, title: "Layer update", text: "We added layers; queues should improve.", topicId: 6004, postNumber: 2 });
  world.usTracker = [...world.usTracker, q1];
  let gem = world.geminiModels.length;
  let aiCalls = (await ai()).calls;
  await poll(); await settle();
  assert.deepEqual(world.geminiModels.slice(gem), ["gemini-3.5-flash-lite", "gemini-3.6-flash"], "each Gemini model tried once");
  assert.equal((await ai()).calls, aiCalls + 1, "Workers AI used");
  assert.equal((await events(`doc_key = 'post:us:${q1.id}'`))[0].classified_by, "workers-ai");
  const q2 = forumPost({ region: "us", categoryId: 348, title: "Camping feedback", text: "Glad you like campfires!", author: "Aggrend", topicId: 6005, postNumber: 5 });
  world.usTracker = [...world.usTracker, q2];
  await poll(); await settle();
  assert.equal(world.geminiModels.length, gem + 2, "paused Gemini models not called again");
  assert.equal((await events(`doc_key = 'post:us:${q2.id}'`))[0].classified_by, "workers-ai");
  const models6 = (await call("/status")).body.models;
  assert.ok(models6.gemini.every(m => m.pausedUntil), "/status shows both pauses");
  ok("Gemini daily quota on both models: Workers AI classifies instead, both paused instead of retried every batch");

  // 7. Both models out of quota: urgent Blue Post alerts on keywords now; routine post waits, then falls back.
  await ai("quota");
  const urgent = forumPost({ region: "us", categoryId: 348, title: "Login queue status", text: "Queues are long on Normal realms; adding capacity.", topicId: 6006, postNumber: 2 });
  const routine = forumPost({ region: "us", categoryId: 348, title: "Love the Legacy system", text: "Thanks for the kind words!", author: "Aggrend", topicId: 6007, postNumber: 9 });
  world.usTracker = [...world.usTracker, urgent, routine];
  before = alerts().length;
  await poll();
  s = await settle({ retries: false });
  assert.equal((await events(`doc_key = 'post:us:${urgent.id}'`))[0].classified_by, "keywords");
  assert.equal(alerts().length, before + 1);
  assert.ok(!alerts().at(-1).embeds[0].description.includes("TL;DR"), "no TL;DR without a model");
  assert.match(alerts().at(-1).embeds[0].description, /Queues are long on Normal realms/, "the alert shows the post itself");
  assert.equal((await events(`doc_key = 'post:us:${routine.id}'`))[0].state, "pending", "routine post waits for a model");
  // (review #4) Age nudged_at, defer once more, and check the deferral refreshed it.
  await db.prepare("UPDATE events SET nudged_at = datetime('now', '-1 hour') WHERE doc_key = ?").bind(`post:us:${routine.id}`).run();
  await settle({ maxRounds: 1 });
  assert.equal((await db.prepare("SELECT nudged_at > datetime('now', '-1 minute') AS fresh FROM events WHERE doc_key = ?").bind(`post:us:${routine.id}`).first()).fresh, 1,
    "deferral refreshes nudged_at so the sweeper doesn't queue a duplicate (review #4)");
  for (let i = 0; i < 6; i++) await settle({ maxRounds: 1 });
  const r = (await events(`doc_key = 'post:us:${routine.id}'`))[0];
  assert.equal(r.state, "done");
  assert.equal(r.classified_by, "keywords");
  assert.equal(r.digest_state, "queued");
  await ai("ok");
  await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
  world.geminiMode = "ok";
  ok("no model available: urgent Blue Post alerts on keywords at once; routine post retried, then classified");

  // 8. Hotfix post edited in place: only the new section is triaged, alerted once. Blizzard renames
  //    it for the new day at the same time: the alert has the new title, without the date line.
  assert.ok(world.newsHtml.includes("<h3>Hotfixes: November 4, 2026</h3>"));
  world.newsHtml = world.newsHtml.replace("<h3>Hotfixes: November 4, 2026</h3>", "<h3>Hotfixes: November 6, 2026</h3>"); // the URL stays: renamed in 7
  world.articles["2"] = articlePage(["November 6, 2026", "WoW: Forever", "Fixed an issue causing realms to go offline during login queues.",
    "November 4, 2026", "World of Warcraft: Midnight", "Fixed an issue with Delves for Midnight players only."]);
  await makeDue("key = 'news:2'");
  before = alerts().length;
  await poll(); await settle();
  const p8 = world.geminiCalls.at(-1);
  assert.ok(p8.includes("[EDITED"));
  assert.ok(p8.includes("[NEW] Fixed an issue causing realms to go offline"));
  assert.ok(p8.includes("\nFixed an issue with Delves for Midnight players only."), "old text present unmarked as context");
  assert.equal(alerts().length, before + 1);
  assert.equal(alerts().at(-1).embeds[0].title, "Hotfixes: November 6, 2026 (updated)");
  assert.ok(!alerts().at(-1).embeds[0].description.split("\n").includes("November 6, 2026"), "no line that is only the title's date");
  assert.equal((await doc("news:2")).title, "Hotfixes: November 6, 2026");
  await makeDue("key = 'news:2'");
  gem = world.geminiCalls.length;
  await poll(); s = await settle();
  assert.equal(s.work, 0, "probe unchanged → nothing queued");
  assert.equal(world.geminiCalls.length, gem);
  ok("hotfix post edit: probe detects it, only [NEW] lines judged, alerted once");

  // 8b. An edit that only adds a video (its link line is shorter than the usual minimum) has no text
  //     to judge: no model call, never an alert; it goes to the digest, as the article is relevant.
  world.articles["2"] = world.articles["2"].replace("</article>", `<iframe src="https://www.youtube.com/embed/mFOkBPMKJhc"></iframe></article>`);
  await makeDue("key = 'news:2'");
  gem = world.geminiCalls.length;
  before = alerts().length;
  await poll(); await settle();
  const e8b = (await events("doc_key = 'news:2' AND kind = 'edit'")).filter(e => e.content.includes("[NEW] https://youtu.be/mFOkBPMKJhc"));
  assert.equal(e8b.length, 1, "an edit event for the added video");
  assert.deepEqual([e8b[0].state, e8b[0].classified_by, e8b[0].relevant, e8b[0].critical, e8b[0].digest_state], ["done", "video-edit", 1, 0, "queued"]);
  assert.equal(world.geminiCalls.length, gem, "no model call");
  assert.equal(alerts().length, before, "no alert");
  ok("an edit that only adds a video goes to the digest, without the model");

  // 9. Only the related-articles card changes → probe ignores it.
  world.articles["2"] = world.articles["2"].replace("Related: Skyborne story", "Related: Something completely different now");
  await makeDue("key = 'news:2'");
  await poll(); s = await settle();
  assert.equal(s.work, 0, "related-article changes don't trigger a fetch");
  ok("changes outside the article body are ignored by the probe");

  // 10. Known Issues threads (US + EU copy) edited the same way → one alert. A second, different edit
  //     to the US thread alerts again (v3.2 would have dropped it as a duplicate).
  const kiUs = forumPost({ region: "us", categoryId: 348, title: "WoW: Forever Launch Known Issues", text: "We are tracking the following issues.\nSome quest givers are missing.", topicId: 6100 });
  const kiEu = forumPost({ region: "eu", categoryId: 360, title: "WoW: Forever Launch Known Issues", text: "We are tracking the following issues.\nSome quest givers are missing.", author: "Linxy", topicId: 7100 });
  world.usTracker = [...world.usTracker, kiUs];
  world.euTracker = [...world.euTracker, kiEu];
  await poll(); await settle();
  assert.equal((await doc(`post:us:${kiUs.id}`)).watch_tier, 2);
  const edit = extra => ["We are tracking the following issues.", ...extra, "Some quest givers are missing."].map(l => `<p>${l}</p>`).join("");
  world.posts[`us:${kiUs.id}`].cooked = edit(["Players are stuck in login queues on Normal realms; we are adding capacity."]);
  world.posts[`eu:${kiEu.id}`].cooked = edit(["Players are stuck in login queues on Normal realms; we are adding capacity."]);
  await makeDue("key IN ('post:us:" + kiUs.id + "', 'post:eu:" + kiEu.id + "')");
  before = alerts().length;
  await poll(); await settle();
  assert.equal(alerts().length, before + 1, "one alert; EU copy collapsed");
  assert.match(alerts().at(-1).embeds[0].title, /Known Issues \(updated\)/);
  world.posts[`us:${kiUs.id}`].cooked = edit(["Players are stuck in login queues on Normal realms; we are adding capacity.", "Some realms are offline for an emergency restart."]);
  await makeDue("key = 'post:us:" + kiUs.id + "'");
  await poll(); await settle();
  assert.equal(alerts().length, before + 2, "second, different edit to the same thread alerts again");
  assert.ok(world.geminiCalls.at(-1).includes("[NEW] Some realms are offline"));
  ok("Blue Post thread edits: US/EU copies collapse; successive edits each alert");

  // 11. Self-healing: a lost classify message is re-queued by the sweeper.
  const lost = forumPost({ region: "us", categoryId: 348, title: "Realm restart tonight", text: "Normal realms restart at 2 a.m. for maintenance.", topicId: 6200, postNumber: 2 });
  world.usTracker = [...world.usTracker, lost];
  await poll();
  await settle({ maxRounds: 1 });                   // work runs; classify message is produced…
  await (await fakes.fetch("http://fakes/drain")).json(); // …and lost
  const lostId = `post:us:${lost.id}@new`;
  assert.equal((await events(`id = '${lostId}'`))[0].state, "pending");
  await db.prepare("UPDATE events SET nudged_at = datetime('now', '-1 hour') WHERE id = ?").bind(lostId).run();
  before = alerts().length;
  await poll(); await settle();
  assert.equal((await events(`id = '${lostId}'`))[0].state, "done");
  assert.equal(alerts().length, before + 1);
  ok("sweeper re-queues work whose queue message was lost");

  // 12. Digest: not before 5 PM Pacific; Discord fails at 5:00; retried at 5:05; sent once.
  // Earlier tests' alerts share the bulk items' small topic ids; out of the way, or they'd join those threads (12j).
  await db.prepare("UPDATE events SET digest_state = 'sent' WHERE critical = 1 AND digest_state IS NULL").run();
  const bulk = [];
  for (let i = 0; i < 40; i++) {
    const news = i % 4 === 0;
    bulk.push(db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, digest_state)
      VALUES (?, 'x', 'new', ?, ?, ?, 'Kaivax', ?, 'done', 1, 0, 'Developer Blue Post', ?, 'queued')`)
      .bind(`bulk-${i}`, news ? "Blizzard News" : "Blue Post (US)", `Bulk item ${i}`, `https://us.forums.blizzard.com/en/wow/t/x/${i}/1`,
        `Bulk post ${i} body. ${"More text here. ".repeat(80)}`, `TL;DR for bulk item ${i}.`));
  }
  await db.batch(bulk);
  const queued = (await events("digest_state = 'queued'")).length;
  let d0 = world.discord.length;
  await poll(pt("16:00")); await settle();
  assert.equal(world.discord.length, d0, "no digest before 5 PM Pacific");
  world.discordFailNext = 1;
  world.discordFailStatus = 400; // Discord refused it: nothing was posted
  await poll(pt("17:00")); await settle();
  assert.equal(world.discord.length, d0);
  assert.equal((await events("digest_state = 'queued'")).length, queued);
  await poll(pt("17:05"));
  assert.equal(world.discord.length, d0, "the cron run only queues the digest (the work queue posts it)");
  await settle();
  const digestMsgs = world.discord.slice(d0);
  assert.equal(digestMsgs.length, 1, "one digest message a day");
  const dm = digestMsgs[0];
  // A thread (or posts of one video) is one update: the count is the entries shown, all of them here.
  assert.ok(!dm.embeds[9].description.includes("…and "), "every entry is listed, none only counted");
  assert.equal(dm.content, `${9 + dm.embeds[9].description.split("\n").length} updates today`);
  assert.ok(Number(dm.content.split(" ")[0]) < queued, "earlier posts of one thread are counted once");
  assert.deepEqual(dm.allowed_mentions, { parse: [] });
  // 57 items: nine embeds (Blue Posts blue, news gold), then the rest as a list of linked titles.
  assert.equal(dm.embeds.length, 10);
  assert.ok(dm.embeds.slice(0, 9).every(e => e.title && e.author?.icon_url?.startsWith("https://cdn.discordapp.com/emojis/") && [0x00aeff, 0xf8b700].includes(e.color)) && !dm.embeds[9].title);
  assert.ok(dm.embeds.reduce((n, e) => n + (e.author?.name ?? "").length + (e.title ?? "").length + (e.description ?? "").length, 0) <= 6000 && dm.embeds.every(e => (e.description ?? "").length <= 4096 && !e.footer && !e.fields));
  assert.ok(dm.embeds[9].description.includes("**[Bulk item 1](https://us.forums.blizzard.com/en/wow/t/1/1)** · Blue Post"));
  assert.equal((await events("digest_state = 'queued'")).length, 0, "every queued item went into the one message");
  d0 = world.discord.length;
  await poll(pt("17:10")); await settle();
  assert.equal(world.discord.length, d0, "once per day");
  world.discordFailStatus = 500;
  ok("digest: waits for 5 PM Pacific, retries after Discord refuses it, drains the queue, sends once");

  // 12b. A day with more items than the digest loads (DIGEST_MAX_ITEMS = 500) is still ONE message.
  const queueBulk = async (n, prefix) => {
    const stmts = [];
    for (let i = 0; i < n; i++) {
      stmts.push(db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, digest_state)
        VALUES (?, 'x', 'new', 'Blue Post (US)', ?, ?, 'Kaivax', ?, 'done', 1, 0, 'Developer Blue Post', '', 'queued')`)
        .bind(`${prefix}-${i}`, `${prefix} item ${i}`, `https://us.forums.blizzard.com/en/wow/t/${prefix}/${i}/1`, `Body ${i}. ${"Text. ".repeat(50)}`));
    }
    for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  };
  const nextDigestDay = async () => db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
  // The one "digest in progress" row every run (scheduled or manual) must create before posting.
  const inFlight = (name, ids, state, ageMin) => db.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('digest:inflight', ?, datetime('now', ?))`)
    .bind(JSON.stringify({ name, ids, state }), `-${ageMin} minutes`).run();
  const digestDay = async () => (await db.prepare("SELECT value FROM kv WHERE key = 'digest:last'").first())?.value ?? null;
  await nextDigestDay();
  // A sent alert whose thread's only queued post (big-late, the newest) is past the limit: never shown
  // on its own, not counted.
  await db.batch([
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, alert_state, created_at)
      VALUES ('big-alert', 'x', 'new', 'Blue Post (US)', 'Big alert', 'https://us.forums.blizzard.com/en/wow/t/big/9999/2', 'Kaivax', 'Body.', 'done', 1, 1, 'Developer Blue Post', '', 'sent', datetime('now', '-1 hour'))`),
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, digest_state, created_at)
      VALUES ('big-late', 'x', 'new', 'Blue Post (US)', 'Big late', 'https://us.forums.blizzard.com/en/wow/t/big/9999/1', 'Kaivax', 'Body.', 'done', 1, 0, 'Developer Blue Post', '', 'queued', datetime('now', '+1 minute'))`)
  ]);
  await queueBulk(509, "big");
  d0 = world.discord.length;
  await poll(pt("17:00")); await settle();
  assert.equal(world.discord.length, d0 + 1, "one message");
  assert.equal(world.discord.at(-1).content, "510 updates today");
  assert.ok(!JSON.stringify(world.discord.at(-1)).includes("Big alert"));
  assert.equal((await events("id = 'big-alert'"))[0].digest_state, null);
  assert.match(world.discord.at(-1).embeds.at(-1).description, /…and \d+ more updates$/);
  assert.equal((await events("digest_state = 'queued'")).length, 0, "everything counted is marked sent");
  await poll(pt("17:05")); await settle();
  assert.equal(world.discord.length, d0 + 1, "no second message that day");
  ok("digest: more items than it loads → still one message, the rest counted");

  // 12c. Discord takes the digest but the reply is lost → treated as sent, never posted twice.
  await nextDigestDay();
  await queueBulk(3, "lost");
  world.discordDropReplyNext = 1;
  d0 = world.discord.length;
  await poll(pt("17:00")); await settle();
  assert.equal(world.discord.length, d0 + 1);
  assert.equal((await events("digest_state = 'queued'")).length, 0, "an unanswered post counts as sent");
  await poll(pt("17:05")); await settle();
  assert.equal(world.discord.length, d0 + 1, "not posted again");
  // A 5xx is just as unclear (Discord may have taken it before the error): also counted as sent.
  await nextDigestDay();
  await queueBulk(2, "e503");
  world.discordFailNext = 1;
  world.discordFailStatus = 503;
  d0 = world.discord.length;
  await poll(pt("17:00")); await settle();
  world.discordFailStatus = 500;
  assert.equal((await events("digest_state = 'queued'")).length, 0, "a 5xx counts as sent");
  await poll(pt("17:05")); await settle();
  assert.equal(world.discord.length, d0, "and isn't retried");
  ok("digest: a lost reply or a 5xx from Discord doesn't make it post the digest twice");

  // 12d. A run posted the digest but stopped before marking its items → the next run marks them
  //      without posting again.
  await nextDigestDay();
  await queueBulk(2, "half");
  await inFlight(digestToday, ["half-0", "half-1"], "posting", 10);
  d0 = world.discord.length;
  await poll(pt("17:10")); await settle();
  assert.equal(world.discord.length, d0, "the earlier run's digest isn't posted again");
  assert.equal((await events("digest_state = 'queued'")).length, 0);
  assert.equal(await digestDay(), digestToday, "and the day is closed");
  ok("digest: a run that posted but didn't finish is completed without a second post");

  // 12e. A manual /run-digest is posting right now → the scheduled run leaves it alone.
  await nextDigestDay();
  await queueBulk(2, "busy");
  await inFlight("manual:2026-11-04T22:59:00.000Z", ["busy-0", "busy-1"], "posting", 0);
  d0 = world.discord.length;
  await poll(pt("17:10")); await settle();
  assert.equal(world.discord.length, d0, "no second post while another run is posting");
  assert.equal((await events("digest_state = 'queued'")).length, 2, "its items are left to that run");
  assert.notEqual(await digestDay(), digestToday, "the day isn't closed for it either");
  await db.prepare(`UPDATE kv SET updated_at = datetime('now', '-10 minutes') WHERE key = 'digest:inflight'`).run();
  await poll(pt("17:15")); await settle();
  assert.equal((await events("digest_state = 'queued'")).length, 0, "once that run is clearly over, its items are marked sent");
  assert.equal(world.discord.length, d0, "and not posted again by the scheduled run");
  ok("digest: a manual and a scheduled run can't both post the same items");

  // 12f. An unfinished claim from another day or a manual send is completed first; today's digest
  //      then covers only what's left.
  await nextDigestDay();
  await queueBulk(2, "old");
  await queueBulk(1, "new");
  await inFlight("manual:2026-11-01T10:00:00.000Z", ["old-0", "old-1"], "posting", 3 * 24 * 60);
  d0 = world.discord.length;
  await poll(pt("17:00")); await settle();
  assert.equal(world.discord.length, d0 + 1);
  assert.equal(world.discord.at(-1).content, "1 update today", "the older run's items aren't posted again");
  assert.equal((await events("digest_state = 'queued'")).length, 0);
  ok("digest: an older unfinished run is completed, whatever its day, without reposting its items");

  // 12g. A run stopped while still preparing (before it reached Discord) → nothing was posted, so
  //      the next run simply sends the digest.
  await nextDigestDay();
  await queueBulk(2, "prep");
  await inFlight(digestToday, [], "preparing", 10);
  d0 = world.discord.length;
  await poll(pt("17:20")); await settle();
  assert.equal(world.discord.length, d0 + 1, "the digest is sent");
  assert.equal(world.discord.at(-1).content, "2 updates today");
  assert.equal((await events("digest_state = 'queued'")).length, 0);
  ok("digest: a run that stopped before posting doesn't cost the day its digest");

  // 12h. /run-digest sends today's digest now, and it is the day's only one: the scheduled run then
  //      skips, and a second manual send does nothing.
  await nextDigestDay();
  await queueBulk(2, "manual");
  d0 = world.discord.length;
  const manual1 = await call("/run-digest");
  assert.equal(manual1.status, 200);
  assert.equal(world.discord.length, d0 + 1, "the manual send posts the digest");
  assert.equal(await digestDay(), digestToday, "and it counts as today's digest");
  await queueBulk(1, "after");
  await poll(pt("17:00")); await settle();
  assert.equal(world.discord.length, d0 + 1, "no second digest at 5 PM");
  const manual2 = await call("/run-digest");
  assert.equal(world.discord.length, d0 + 1, "nor from a second manual send");
  assert.equal(manual2.body.alreadySentToday, true);
  assert.equal((await events("digest_state = 'queued'")).length, 1, "the late item waits for tomorrow's digest");
  ok("digest: a manual send is the day's one digest");

  // 12i. "Digest sent" for a later day also closes every earlier one, and isn't moved back.
  await nextDigestDay();
  await db.prepare("INSERT INTO kv (key, value, updated_at) VALUES ('digest:last', '2099-01-01', datetime('now'))").run();
  await queueBulk(1, "later");
  d0 = world.discord.length;
  await poll(pt("17:10")); await settle();
  await call("/run-digest");
  assert.equal(world.discord.length, d0, "no digest for an earlier day, scheduled or manual");
  assert.equal(await digestDay(), "2099-01-01", "the later day stays recorded");
  // A run completing an older unfinished digest doesn't move the day back (here today's own send is
  // then refused, so only that older close is written).
  await db.prepare("UPDATE events SET digest_state = 'sent' WHERE digest_state = 'queued'").run();
  await nextDigestDay();
  await db.prepare("INSERT INTO kv (key, value, updated_at) VALUES ('digest:last', '2026-11-03', datetime('now'))").run();
  await queueBulk(1, "older");
  await queueBulk(1, "today");
  await inFlight("2026-11-01", ["older-0"], "posting", 10);
  world.discordFailNext = 1;
  world.discordFailStatus = 400;
  await poll(pt("17:10")); await settle();
  world.discordFailStatus = 500;
  assert.equal(await digestDay(), "2026-11-03", "completing the 11-01 digest doesn't move the day back");
  ok("digest: the 'sent' day only moves forward");
  await db.prepare("UPDATE events SET digest_state = 'sent' WHERE digest_state = 'queued'").run();
  await nextDigestDay();

  // 12j. Posts of one thread are one digest item; an alert joins only a thread that has a queued post.
  // topic: 9001 unless given; alert: "sent" / "pending" (critical), or null (a queued digest post).
  const threadPost = (id, n, alert, summary, topic = 9001) => db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, alert_state, digest_state)
    VALUES (?, 'x', 'new', 'Blue Post (US)', ?, ?, 'Kaivax', 'Body.', 'done', 1, ?, 'Developer Blue Post', ?, ?, ?)`)
    .bind(id, "Faction Balance", `https://us.forums.blizzard.com/en/wow/t/faction-balance/${topic}/${n}`, alert ? 1 : 0, summary, alert, alert ? null : "queued");
  await db.batch([
    threadPost("thr-1", 1, "sent", "Character creation limited."),
    threadPost("thr-158", 158, null, "Trials had no impact."),
    threadPost("thr-174", 174, "sent", "Zone populations lowered."),
    threadPost("thr-pending", 180, "pending", "Alert not posted yet: never in the digest before its own post."),
    threadPost("lone-alert", 1, "sent", "Alert with no queued post in its thread.", 9002)
  ]);
  // Its alert is still on its way: just nudged, so the sweeper doesn't post it during these runs.
  await db.prepare("UPDATE events SET nudged_at = datetime('now') WHERE id = 'thr-pending'").run();
  d0 = world.discord.length;
  // Discord refuses the first try; the retry shows the same thread TL;DR without asking Gemini again
  // (other servers' channels may already have the first version).
  world.discordFailNext = 1;
  world.discordFailStatus = 400;
  await poll(pt("17:00")); await settle();
  world.discordFailStatus = 500;
  assert.equal(world.discord.length, d0);
  const gem12j = world.geminiCalls.length;
  assert.equal(world.geminiModels.at(-1), "gemini-3.5-flash-lite", "thread TL;DRs come from the main model only");
  await poll(pt("17:05")); await settle();
  assert.equal(world.geminiCalls.length, gem12j, "the retry reuses the day's thread TL;DR");
  assert.equal(world.discord.length, d0 + 1);
  const grouped = world.discord.at(-1);
  assert.equal(grouped.content, "1 update today", "the thread is one update; the lone alert stays out");
  assert.equal(grouped.embeds[0].title, "Faction Balance · 3 posts");
  assert.equal(grouped.embeds[0].description,
    "> Faction Balance: 3 posts summed up.\n" +
    "[#1](https://us.forums.blizzard.com/en/wow/t/9001/1) · [#158](https://us.forums.blizzard.com/en/wow/t/9001/158) · [#174](https://us.forums.blizzard.com/en/wow/t/9001/174)",
    "one TL;DR for the whole thread, from one Gemini call");
  const tldrCall = world.geminiCalls.at(-1);
  assert.ok(tldrCall.startsWith("Write one TL;DR") && /<post>\nBody\.\nTL;DR: Trials had no impact\.\n<\/post>/.test(tldrCall), "the model sees each post's text, then its TL;DR");
  assert.deepEqual((await events("id LIKE 'thr-%' OR id = 'lone-alert'")).map(e => [e.id, e.digest_state]).sort(),
    [["lone-alert", null], ["thr-1", "sent"], ["thr-158", "sent"], ["thr-174", "sent"], ["thr-pending", null]], "alerts shown in a thread aren't shown again");
  ok("digest: a thread's posts are one item; its alerts come along only beside a queued post");
  await nextDigestDay();

  // An edit whose only added line is past the digest's excerpt size still shows that line.
  {
    const filler = Array.from({ length: 400 }, (_, i) => `Old known issue number ${i} with some quests.`).join("\n");
    await db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, relevant, critical, category, summary, digest_state)
      VALUES ('long-edit', 'news:77', 'edit', 'Blizzard News', 'Known Issues (updated)', 'https://news.blizzard.com/en-us/article/77/x', 'Blizzard', ?, 'done', 1, 0, 'Bug Fix', '', 'queued')`)
      .bind(`[EDITED: lines marked [NEW] were added since the last check]\n## Known Issues\n${filler}\n[NEW] Pets vanish after a loading screen in Barrow Deeps.`).run();
    d0 = world.discord.length;
    assert.equal((await call("/run-digest")).status, 200);
    assert.match(JSON.stringify(world.discord.slice(d0)), /Pets vanish after a loading screen/);
    await nextDigestDay();
  }
  ok("digest: an edit's added line far down a long article still shows");

  // /status shows a digest in progress.
  await inFlight("manual:2026-11-04T23:30:00.000Z", [], "posting", 0);
  const inflightStatus = (await call("/status")).body.digestInFlight;
  assert.deepEqual([inflightStatus?.name, inflightStatus?.state], ["manual:2026-11-04T23:30:00.000Z", "posting"]);
  await nextDigestDay();

  // 13. Health: news parser returns nothing for 30 min → one warning; stuck work → queue warning.
  world.newsHtml = "<html><body>Loading…</body></html>";
  d0 = world.discord.length;
  for (let i = 0; i < 7; i++) { await poll(); await settle(); }
  let warnings = world.discord.slice(d0).filter(m => /health warning/.test(m.embeds?.[0]?.title ?? ""));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].embeds[0].description, /news/);
  await db.prepare(`INSERT INTO documents (key, kind, source, url, title, author, status, first_seen, nudged_at)
    VALUES ('post:us:1', 'post', 'Blue Post (US)', 'u', 't', 'a', 'new', datetime('now', '-2 hours'), datetime('now'))`).run();
  d0 = world.discord.length;
  await poll();
  warnings = world.discord.slice(d0).filter(m => /health warning/.test(m.embeds?.[0]?.title ?? ""));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].embeds[0].description, /queues/);
  await (await fakes.fetch("http://fakes/drain")).json();
  // (audit #3) A digest item still waiting after a day: Discord keeps refusing the digest.
  await db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, digest_state, created_at)
    VALUES ('stuck-digest', 'news:x', 'new', 'Blizzard News', 't', 'u', 'a', 'c', 'done', 'queued', datetime('now', '-26 hours'))`).run();
  await db.prepare("DELETE FROM kv WHERE key = 'warn:backlog'").run();
  // Not stuck when the day's digest already went (e.g. sent early by hand): the item waits for the next one.
  await db.prepare("INSERT INTO kv (key, value) VALUES ('digest:last', '2099-01-01')").run();
  assert.equal((await call("/status")).body.stuck.digest, 0);
  await db.prepare("DELETE FROM kv WHERE key = 'digest:last'").run();
  d0 = world.discord.length;
  await poll();
  warnings = world.discord.slice(d0).filter(m => /health warning/.test(m.embeds?.[0]?.title ?? ""));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].embeds[0].description, /1 digest item\(s\) waiting: a digest was due/);
  assert.equal((await call("/status")).body.stuck.digest, 1);
  await db.prepare("DELETE FROM events WHERE id = 'stuck-digest'").run();
  await (await fakes.fetch("http://fakes/drain")).json();
  // An alert that gave up, and a post to another server's channel stuck pending.
  await db.batch([
    // nudged_at: when its last attempt failed. Failed 2 days ago and never reported (no mark yet): reported.
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, alert_state, nudged_at, created_at)
      VALUES ('gave-up', 'news:x', 'new', 'Blizzard News', 't', 'u', 'a', 'c', 'done', 'failed', datetime('now', '-2 days'), datetime('now', '-2 days'))`),
    // Failing in a second that isn't over yet: left for the next run, not lost behind the mark.
    db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, alert_state, nudged_at)
      VALUES ('gave-up-now', 'news:y', 'new', 'Blizzard News', 't', 'u', 'a', 'c', 'done', 'failed', datetime('now', '+1 minute'))`),
    db.prepare("INSERT INTO webhooks (id, token, channel_id, manage_hash) VALUES ('390000000000000001', 'x', '490000000000000001', 'h')"),
    db.prepare("INSERT INTO broadcasts (id, kind, payload) VALUES ('stuck-b', 'alert', '{}')"),
    db.prepare("INSERT INTO deliveries (broadcast_id, webhook_id, state, created_at) VALUES ('stuck-b', '390000000000000001', 'pending', datetime('now', '-2 hours'))"),
    db.prepare("DELETE FROM kv WHERE key = 'warn:backlog'")
  ]);
  const healthRun = async () => {
    await db.prepare("DELETE FROM kv WHERE key = 'warn:backlog'").run();
    d0 = world.discord.length;
    await poll();
    const w = world.discord.slice(d0).filter(m => /health warning/.test(m.embeds?.[0]?.title ?? ""));
    assert.equal(w.length, 1);
    return w[0].embeds[0].description;
  };
  let desc = await healthRun();
  assert.match(desc, /1 alert\(s\) gave up/);
  assert.match(desc, /1 post\(s\) to other servers' channels pending/);
  await db.prepare("UPDATE events SET nudged_at = datetime('now', '-1 second') WHERE id = 'gave-up-now'").run();
  assert.match(await healthRun(), /1 alert\(s\) gave up/, "the later failure is reported on the next run");
  // Each reported once, cooldown or not.
  assert.doesNotMatch(await healthRun(), /gave up/, "a failed alert is reported once");
  await db.batch([
    db.prepare("DELETE FROM events WHERE id IN ('gave-up', 'gave-up-now')"), db.prepare("DELETE FROM deliveries WHERE broadcast_id = 'stuck-b'"),
    db.prepare("DELETE FROM broadcasts WHERE id = 'stuck-b'"), db.prepare("DELETE FROM webhooks")
  ]);
  await (await fakes.fetch("http://fakes/drain")).json();
  ok("health: broken source, stuck queue, stuck digest, a failed alert and stuck fan-out each produce a warning");

  // 14. /status and /debug
  const st = (await call("/status")).body;
  assert.ok(st.today["classified:gemini"] > 0 && st.today["classified:gemini-backup"] > 0 && st.today["classified:workers-ai"] > 0 && st.today["classified:keywords"] > 0);
  assert.ok(st.watching.some(w => w.key === "news:2" && w.watch_tier === 3));
  world.newsHtml = newsCard(2, "Hotfixes: November 4, 2026", "x");
  const dbg = (await call("/debug")).body;
  assert.deepEqual(dbg.categories.us.ids, [347, 348]);
  assert.deepEqual(dbg.categories.eu.ids, [359, 360]);
  // news:2 has had a video since 8b: its link comes first, then the body.
  assert.deepEqual(dbg.articleProbe.firstLines.slice(0, 2), ["https://youtu.be/mFOkBPMKJhc", "# Article"]);
  assert.ok(dbg.articleProbe.lines > 3);
  assert.ok(dbg.postProbe.fields.includes("cooked"));
  ok("/status shows counters, pauses and watch list; /debug shows categories and extraction samples");

  {
    // 15. Other servers: the public "Add to Discord" page (OAuth webhook.incoming), per-server roles, fan-out.
    const page = async (path, init = {}) => {
      const res = await mf.dispatchFetch(`http://localhost${path}`, { redirect: "manual", ...init });
      return { status: res.status, headers: res.headers, text: await res.text() };
    };
    const startInstall = async () => {
      const r = await page("/discord/install");
      assert.equal(r.status, 302);
      return { state: new URL(r.headers.get("location")).searchParams.get("state"), cookie: r.headers.get("set-cookie").split(";")[0], r };
    };
    const GUILD = "523456789012345678";
    const hookToken = id => `tok_${id}_${"x".repeat(40)}`;
    const connect = async ({ webhookId, channelId, guildId = GUILD, install }) => {
      const code = `code-${webhookId}`;
      world.oauthCodes[code] = { id: webhookId, token: hookToken(webhookId), channel_id: channelId, guild_id: guildId, type: 1, name: "ForeverUpdates" };
      const { state, cookie } = install ?? await startInstall();
      return page(`/discord/callback?code=${code}&state=${state}`, { headers: { Cookie: cookie } });
    };
    const form = (fields) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    const hookRow = id => db.prepare("SELECT * FROM webhooks WHERE id = ?").bind(id).first();
    const sentTo = (id, from = 0) => world.discord.slice(from).filter((m, i) => world.discordTo[from + i] === id);

    {
      let r = await page("/");
      assert.equal(r.status, 200);
      assert.match(r.text, /href="\/discord\/install"/);
      assert.equal(r.headers.get("referrer-policy"), "no-referrer");
      assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
      const { state, cookie, r: inst } = await startInstall();
      const loc = new URL(inst.headers.get("location"));
      assert.equal(`${loc.origin}${loc.pathname}`, "https://discord.com/oauth2/authorize");
      assert.deepEqual([loc.searchParams.get("client_id"), loc.searchParams.get("scope"), loc.searchParams.get("response_type"), loc.searchParams.get("redirect_uri")],
        ["test-client-id", "webhook.incoming", "code", "http://localhost/discord/callback"]);
      assert.match(inst.headers.get("set-cookie"), /^__Host-fu_oauth_state=[\w-]{20,}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);

      // The state must match this browser's cookie (no login CSRF); the code isn't even tried otherwise.
      world.oauthCodes["code-x"] = { id: "300000000000000001", token: hookToken(1), channel_id: "400000000000000001", guild_id: GUILD };
      const exchanges = world.oauthExchanges;
      assert.equal((await page(`/discord/callback?code=code-x&state=${state}`)).status, 400, "no cookie");
      assert.equal((await page(`/discord/callback?code=code-x&state=wrong${state}`, { headers: { Cookie: cookie } })).status, 400, "wrong state");
      r = await page(`/discord/callback?error=access_denied&state=${state}`, { headers: { Cookie: cookie } });
      assert.deepEqual([r.status, /Nothing was added/.test(r.text)], [200, true], "cancelled on Discord's page");
      assert.equal(world.oauthExchanges, exchanges);
      assert.equal((await page(`/discord/callback?code=nope&state=${state}`, { headers: { Cookie: cookie } })).status, 502, "Discord refuses the code");
      assert.equal(await db.prepare("SELECT 1 FROM webhooks").first(), null);
    }
    ok("public page: Add to Discord asks for webhook.incoming; the callback needs the matching state cookie");

    // Two servers' channels; the first sets a role.
    const A1 = "310000000000000001", A_CH = "410000000000000001", B = "320000000000000002", B_CH = "420000000000000002", A2 = "330000000000000003";
    const ROLE = "623456789012345678";
    let d0 = world.discord.length;
    let r = await connect({ webhookId: A1, channelId: A_CH });
    assert.equal(r.status, 303);
    assert.match(r.headers.get("set-cookie"), /Max-Age=0/, "the state cookie is cleared");
    const manageA1 = r.headers.get("location");
    const keyA1 = new URL(manageA1, "http://localhost").searchParams.get("key");
    assert.match(manageA1, /^\/discord\/manage\?id=310000000000000001&key=[\w-]{40,}&new=1$/);
    const rowA1 = await hookRow(A1);
    assert.deepEqual([rowA1.token, rowA1.channel_id, rowA1.guild_id, rowA1.role_id], [hookToken(A1), A_CH, GUILD, null]);
    assert.ok(rowA1.manage_hash && !rowA1.manage_hash.includes(keyA1), "only the key's hash is stored");
    const welcome = sentTo(A1, d0);
    assert.equal(welcome.length, 1);
    assert.match(welcome[0].embeds[0].title, /set up in this channel/);
    assert.deepEqual(welcome[0].allowed_mentions, { parse: [] });
    r = await page(manageA1);
    assert.deepEqual([r.status, /This channel is set up/.test(r.text), r.text.includes(`discord.com/channels/${GUILD}/${A_CH}`)], [200, true, true]);
    assert.equal((await page(`/discord/manage?id=${A1}&key=wrong`)).status, 404);
    assert.equal((await page(`/discord/manage?id=${A1}`)).status, 404);

    d0 = world.discord.length;
    r = await page("/discord/manage", form({ id: A1, key: keyA1, action: "role", role: "Raiders" }));
    assert.deepEqual([r.status, /isn't a role ID/.test(r.text), world.discord.length], [400, true, d0], "a bad role is refused; nothing posted");
    r = await page("/discord/manage", form({ id: A1, key: "wrong", action: "role", role: ROLE }));
    assert.equal(r.status, 404, "the key is needed to change it");
    r = await page("/discord/manage", form({ id: A1, key: keyA1, action: "role", role: GUILD }));
    assert.equal(r.status, 400, "@everyone (the server's own ID) is refused");
    r = await page("/discord/manage", form({ id: A1, key: keyA1, action: "role", role: `<@&${ROLE}>` }));
    assert.equal(r.status, 303);
    assert.match(r.headers.get("location"), /&saved=1$/);
    assert.equal((await hookRow(A1)).role_id, ROLE);
    const notice = sentTo(A1, d0);
    assert.equal(notice.length, 1);
    assert.match(notice[0].content, new RegExp(`<@&${ROLE}>`));
    assert.deepEqual(notice[0].allowed_mentions, { parse: [] }, "showing the role doesn't ping it");
    // A test alert pings the channel's role (and only it).
    d0 = world.discord.length;
    r = await page("/discord/manage", form({ id: A1, key: keyA1, action: "test" }));
    assert.equal(r.status, 303);
    assert.match(r.headers.get("location"), /&tested=1$/);
    const test = sentTo(A1, d0);
    assert.equal(test.length, 1);
    assert.match(test[0].content, new RegExp(`^<@&${ROLE}> Test alert`));
    assert.deepEqual(test[0].allowed_mentions, { parse: [], roles: [ROLE] });
    assert.match((await page(r.headers.get("location"))).text, /A test alert was posted in the channel, pinging the role/);
    assert.equal((await page("/discord/manage", form({ id: A1, key: "wrong", action: "test" }))).status, 404, "the key is needed");
    assert.equal((await connect({ webhookId: B, channelId: B_CH, guildId: "723456789012345678" })).status, 303);

    // The same channel added again: its earlier webhook is deleted and replaced, keeping the role.
    // An alert still waiting for the old webhook moves to the new one; finished rows don't.
    await db.prepare(`INSERT INTO deliveries (broadcast_id, webhook_id, state) VALUES ('t-waiting', ?1, 'pending'), ('t-done', ?1, 'sent')`).bind(A1).run();
    r = await connect({ webhookId: A2, channelId: A_CH });
    assert.equal(r.status, 303);
    const keyA2 = new URL(r.headers.get("location"), "http://localhost").searchParams.get("key");
    assert.ok(world.deletedWebhooks.includes(A1));
    assert.equal(await hookRow(A1), null);
    assert.equal((await hookRow(A2)).role_id, ROLE);
    assert.equal((await page(manageA1)).status, 404, "the old manage link stops working");
    const moved = (await db.prepare("SELECT broadcast_id, webhook_id, state FROM deliveries WHERE broadcast_id LIKE 't-%'").all()).results;
    assert.deepEqual(moved, [{ broadcast_id: "t-waiting", webhook_id: A2, state: "pending" }]);
    await db.prepare("DELETE FROM deliveries WHERE broadcast_id LIKE 't-%'").run();
    let st = await call("/status");
    assert.equal(st.body.subscribers.channels, 2);
    assert.ok(!JSON.stringify(st.body).includes("tok_"), "/status never shows webhook tokens");
    ok("public page: a channel is added from Discord's answer, sets its own role, and re-adding it replaces it");

    // A critical alert reaches the owner and both servers, each with its own role (or none).
    world.geminiMode = "ok"; world.geminiModelMode = {}; await ai("ok");
    await db.prepare("DELETE FROM kv WHERE key LIKE 'pause:%'").run();
    d0 = world.discord.length;
    world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Emergency realm restarts", text: "Realms are offline for an emergency restart.", topicId: 9101 })];
    await poll(); await settle();
    const owner1 = sentTo("1", d0).filter(m => m.embeds?.[0]?.title?.includes("Emergency realm restarts"));
    const a1 = sentTo(A2, d0), b1 = sentTo(B, d0);
    assert.deepEqual([owner1.length, a1.length, b1.length], [1, 1, 1]);
    assert.deepEqual(a1[0].embeds, owner1[0].embeds, "the same alert");
    assert.deepEqual([a1[0].content, a1[0].allowed_mentions], [`<@&${ROLE}>`, { parse: [], roles: [ROLE] }], "server A pings its role");
    assert.deepEqual([b1[0].content, b1[0].allowed_mentions], [undefined, { parse: [] }], "server B has no role");
    assert.deepEqual([owner1[0].content, owner1[0].allowed_mentions], [undefined, { parse: [] }], "the owner's role setting is its own");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'sent'").first()).n, 2);
    await poll(); await settle();
    assert.equal(world.discord.length, d0 + 3, "nothing is sent twice");
    ok("fan-out: a critical alert goes to every server's channel, each with its own role");

    // Server B deleted the webhook (404): that channel is forgotten. Server A's Discord fails once: its
    // delivery stays pending and the sweeper restarts it once its claim has expired.
    world.goneWebhooks.add(B);
    world.webhookFail[A2] = 1;
    d0 = world.discord.length;
    world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Login queue update", text: "Login queues are back after the restart.", topicId: 9102 })];
    await poll(); await settle();
    assert.equal(await hookRow(B), null, "a deleted webhook removes the channel");
    assert.equal(sentTo(A2, d0).length, 0);
    const pendingA = await db.prepare("SELECT * FROM deliveries WHERE webhook_id = ?").bind(A2).all();
    assert.deepEqual(pendingA.results.map(x => [x.state, x.attempts]).filter(([s]) => s === "pending"), [["pending", 1]]);
    assert.match(pendingA.results.find(x => x.state === "pending").last_error, /502/);
    await poll(); await settle();
    assert.equal(sentTo(A2, d0).length, 0, "not again while its claim holds");
    await db.prepare("UPDATE deliveries SET claimed_at = datetime('now', '-10 minutes') WHERE state = 'pending'").run();
    await db.prepare("UPDATE broadcasts SET nudged_at = datetime('now', '-30 minutes')").run();
    await poll(); await settle();
    assert.equal(sentTo(A2, d0).length, 1, "the sweeper restarted it");
    assert.match(sentTo(A2, d0)[0].embeds[0].title, /Login queue update/);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'pending'").first()).n, 0);
    ok("fan-out: a removed webhook drops its channel; a failed post is retried after its claim expires");

    // The digest goes to every channel too, once a day, without pinging.
    await db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
    world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Thanks for the Skyborne feedback", text: "We read every post. Thank you!", topicId: 9103 })];
    await poll(); await settle();
    d0 = world.discord.length;
    let stateDuringPost = null;
    world.onWebhookPost = async id => {
      if (id === A2) stateDuringPost = (await db.prepare("SELECT state FROM deliveries WHERE webhook_id = ? AND broadcast_id LIKE 'digest:%'").bind(A2).first())?.state;
    };
    await poll(pt("17:05")); await settle();
    world.onWebhookPost = null;
    assert.equal(stateDuringPost, "sent", "marked sent before the post: a run that stops mid-post never reposts it");
    const ownerDigest = sentTo("1", d0).filter(m => /updates? today$/.test(m.content ?? ""));
    const aDigest = sentTo(A2, d0);
    assert.deepEqual([ownerDigest.length, aDigest.length], [1, 1]);
    assert.deepEqual([aDigest[0].content, aDigest[0].embeds], [ownerDigest[0].content, ownerDigest[0].embeds]);
    assert.deepEqual(aDigest[0].allowed_mentions, { parse: [] }, "the digest never pings");
    assert.equal((await db.prepare("SELECT state FROM deliveries WHERE broadcast_id = ?").bind(`digest:${digestToday}`).first())?.state, "sent");
    await poll(pt("17:10")); await settle();
    assert.equal(sentTo(A2, d0).length, 1, "one digest a day");
    ok("fan-out: the daily digest goes to every channel once, without pings");

    // The owner's channel refuses the digest (4xx): other channels get nothing yet, and the retry (which
    // may build a different digest) is what every channel gets, once.
    await db.prepare("DELETE FROM deliveries WHERE broadcast_id LIKE 'digest:%'").run();
    await db.prepare("DELETE FROM broadcasts WHERE id LIKE 'digest:%'").run();
    await db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
    world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Skyborne refused-digest notes", text: "More Skyborne thoughts.", topicId: 9104 })];
    await poll(); await settle();
    d0 = world.discord.length;
    world.discordFailNext = 1;
    world.discordFailStatus = 400;
    await poll(pt("17:00")); await settle();
    world.discordFailStatus = 500;
    assert.equal(sentTo(A2, d0).length, 0, "nothing in other channels while the owner's channel refuses it");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM broadcasts WHERE id LIKE 'digest:%' AND id = ?").bind(`digest:${digestToday}`).first()).n, 0, "the unsent version is removed");
    await poll(pt("17:05")); await settle();
    const ownerRetry = sentTo("1", d0).filter(m => /updates? today$/.test(m.content ?? ""));
    assert.deepEqual([ownerRetry.length, sentTo(A2, d0).length], [1, 1]);
    assert.deepEqual(sentTo(A2, d0)[0].embeds, ownerRetry[0].embeds, "the same digest everywhere");
    ok("fan-out: a digest the owner's channel refused reaches other channels only as the version that's posted");

    // A digest Discord rate-limited (429) wasn't posted: it's retried. After a 5xx it may have been: never again.
    const digestAgain = async (topicId, fail) => {
      await db.prepare("DELETE FROM deliveries WHERE broadcast_id LIKE 'digest:%'").run();
      await db.prepare("DELETE FROM broadcasts WHERE id LIKE 'digest:%'").run();
      await db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
      world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: `Skyborne notes ${topicId}`, text: "Some thoughts on Skyborne.", topicId })];
      await poll(); await settle();
      fail();
      const from = world.discord.length;
      await poll(pt("17:05")); await settle();
      assert.equal(sentTo(A2, from).length, 0);
      const row = await db.prepare("SELECT state, last_error FROM deliveries WHERE webhook_id = ? AND broadcast_id LIKE 'digest:%'").bind(A2).first();
      await db.prepare("UPDATE deliveries SET claimed_at = datetime('now', '-10 minutes') WHERE broadcast_id LIKE 'digest:%'").run();
      await db.prepare("UPDATE broadcasts SET nudged_at = datetime('now', '-30 minutes')").run();
      await poll(pt("17:10")); await settle();
      return { row, later: sentTo(A2, from).length };
    };
    let again = await digestAgain(9105, () => { world.webhook429[A2] = 1; });
    assert.equal(again.row.state, "pending");
    assert.match(again.row.last_error, /rate limited/);
    assert.equal(again.later, 1, "posted once the claim expired");
    again = await digestAgain(9106, () => { world.webhookFail[A2] = 1; });
    assert.equal(again.row.state, "sent");
    assert.match(again.row.last_error, /maybe posted: .*502/);
    assert.equal(again.later, 0, "never reposted");
    ok("fan-out: a rate-limited digest is retried; one that may have been posted is not");

    // Remove from the manage page: the webhook is deleted on Discord too.
    r = await page("/discord/manage", form({ id: A2, key: keyA2, action: "remove" }));
    assert.deepEqual([r.status, /Removed/.test(r.text)], [200, true]);
    assert.ok(world.deletedWebhooks.includes(A2));
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM webhooks").first()).n, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries").first()).n, 0);
    ok("public page: Remove deletes the webhook and forgets the channel");

    // One server can add at most MAX_CHANNELS_PER_SERVER (3) channels; re-adding one of them still works.
    {
      const G = "823456789012345678", id = i => `37000000000000000${i}`, ch = i => `47000000000000000${i}`;
      for (const i of [1, 2, 3]) assert.equal((await connect({ webhookId: id(i), channelId: ch(i), guildId: G })).status, 303);
      r = await connect({ webhookId: id(4), channelId: ch(4), guildId: G });
      assert.deepEqual([r.status, /enough channels/.test(r.text)], [409, true]);
      assert.ok(world.deletedWebhooks.includes(id(4)), "the webhook Discord just created is deleted");
      assert.equal(await hookRow(id(4)), null);
      assert.equal((await connect({ webhookId: id(5), channelId: ch(2), guildId: G })).status, 303, "re-adding a channel isn't a new one");
      await db.prepare("DELETE FROM webhooks").run();
    }
    ok("public page: one server can add at most 3 channels");

    // More channels than one queue message posts to (FANOUT_PER_MESSAGE = 20): the parts chain.
    await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45)
      INSERT INTO webhooks (id, token, channel_id, manage_hash) SELECT printf('35%016d', i), printf('tok_%040d', i), printf('45%016d', i), 'h' FROM n`).run();
    d0 = world.discord.length;
    world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Emergency maintenance tonight", text: "Realms go offline for emergency maintenance.", topicId: 9104 })];
    await poll();
    const fanStats = await settle();
    const many = world.discordTo.slice(d0).filter(id => id?.startsWith("35"));
    assert.deepEqual([many.length, new Set(many).size], [45, 45], "every channel once");
    assert.ok(fanStats.work >= 3, "three fanout messages (20 + 20 + 5)");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'sent'").first()).n, 45);
    assert.ok((await call("/status")).body.today["fanout:alert"] >= 45);
    await db.prepare("DELETE FROM webhooks").run();
    await db.prepare("DELETE FROM deliveries").run();
    ok("fan-out: 45 channels are reached over chained queue messages, each once");

    // 25 channels whose first post failed: once their claims expire, one restart reaches all 25 (20 + 5).
    {
      const ids = Array.from({ length: 25 }, (_, i) => `36${String(i + 1).padStart(16, "0")}`);
      for (const [i, hid] of ids.entries()) {
        await db.prepare("INSERT INTO webhooks (id, token, channel_id, manage_hash) VALUES (?, ?, ?, 'h')").bind(hid, hookToken(hid), `46${String(i + 1).padStart(16, "0")}`).run();
        world.webhookFail[hid] = 1;
      }
      d0 = world.discord.length;
      world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Emergency realm maintenance extended", text: "Realms stay offline for emergency maintenance.", topicId: 9107 })];
      await poll(); await settle();
      assert.equal(world.discordTo.slice(d0).filter(x => x?.startsWith("36")).length, 0);
      await db.prepare("UPDATE deliveries SET claimed_at = datetime('now', '-10 minutes') WHERE state = 'pending'").run();
      await db.prepare("UPDATE broadcasts SET nudged_at = datetime('now', '-30 minutes')").run();
      await poll(); await settle();
      const got = world.discordTo.slice(d0).filter(x => x?.startsWith("36"));
      assert.deepEqual([got.length, new Set(got).size], [25, 25], "all 25 in one restart, each once");
      await db.prepare("DELETE FROM webhooks").run();
      await db.prepare("DELETE FROM deliveries").run();
    }
    ok("fan-out: a restart after failures keeps chaining until every due channel is reached");

    // The channel is re-added while an alert is being posted to its old webhook: the alert goes on to
    // the new webhook right away, not after the sweeper.
    {
      const X1 = "380000000000000001", X2 = "380000000000000002", X_CH = "480000000000000001";
      assert.equal((await connect({ webhookId: X1, channelId: X_CH, guildId: "923456789012345678" })).status, 303);
      let readded = null;
      world.onWebhookPost = async hid => {
        if (hid !== X1) return;
        world.onWebhookPost = null;
        readded = await connect({ webhookId: X2, channelId: X_CH, guildId: "923456789012345678" });
      };
      d0 = world.discord.length;
      world.usTracker = [...world.usTracker, forumPost({ region: "us", categoryId: 348, title: "Emergency realm restart tonight", text: "Realms go offline for an emergency restart tonight.", topicId: 9108 })];
      await poll(); await settle();
      world.onWebhookPost = null;
      assert.equal(readded?.status, 303);
      assert.equal(sentTo(X2, d0).filter(m => m.embeds?.[0]?.title?.includes("Emergency realm restart tonight")).length, 1, "reached the new webhook without waiting");
      assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'pending'").first()).n, 0);
      await db.prepare("DELETE FROM webhooks").run();
      await db.prepare("DELETE FROM deliveries").run();
    }
    ok("fan-out: re-adding a channel mid-post passes its alert on to the new webhook at once");

    // Full: no new sign-ups, and a webhook created anyway (sign-up started before) is deleted.
    const early = await startInstall();
    await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
      INSERT INTO webhooks (id, token, channel_id, manage_hash) SELECT printf('9%017d', i), 'x', printf('8%017d', i), 'h' FROM n`).run();
    assert.match((await page("/")).text, /Sign-ups are closed/);
    assert.equal((await page("/discord/install")).status, 503);
    // A lost settings link while full: re-adding the channel it already posts in still works.
    assert.match((await page("/")).text, /href="\/discord\/install\?reconnect=1"/);
    const re = await page("/discord/install?reconnect=1");
    assert.equal(re.status, 302);
    r = await connect({ webhookId: "340000000000000005", channelId: "800000000000000001",
      install: { state: new URL(re.headers.get("location")).searchParams.get("state"), cookie: re.headers.get("set-cookie").split(";")[0] } });
    assert.equal(r.status, 303, "the subscribed channel gets a new settings link");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM webhooks").first()).n, 100, "replaced, not added");
    r = await connect({ webhookId: "340000000000000004", channelId: "440000000000000004", install: early });
    assert.equal(r.status, 503);
    assert.ok(world.deletedWebhooks.includes("340000000000000004"));
    assert.equal(await hookRow("340000000000000004"), null);
    await db.prepare("DELETE FROM webhooks").run();
    ok("public page: sign-ups stop at MAX_SUBSCRIBERS");

    // A pending delivery whose channel was removed by hand is ignored by the sweeper and /status.
    // The digest's cleanup drops broadcasts (and their deliveries) older than 7 days.
    await db.prepare(`INSERT INTO broadcasts (id, kind, payload, created_at) VALUES
      ('orphan', 'alert', '{}', datetime('now', '-2 hours')), ('old', 'alert', '{}', datetime('now', '-8 days')), ('recent', 'alert', '{}', datetime('now', '-2 days'))`).run();
    await db.prepare(`INSERT INTO deliveries (broadcast_id, webhook_id, state) VALUES
      ('orphan', '399999999999999999', 'pending'), ('old', '399999999999999999', 'sent'), ('recent', '399999999999999999', 'sent')`).run();
    await poll();
    const { work: queuedNow } = await (await fakes.fetch("http://fakes/drain")).json();
    assert.equal(queuedNow.filter(m => m.body.t === "fanout").length, 0, "no fan-out for a removed channel");
    assert.equal((await call("/status")).body.subscribers.pendingDeliveries, 0);
    await db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
    assert.equal((await call("/run-digest")).status, 200);
    const left = (await db.prepare("SELECT id FROM broadcasts WHERE id IN ('orphan', 'old', 'recent') ORDER BY id").all()).results.map(x => x.id);
    assert.deepEqual(left, ["orphan", "recent"]);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE broadcast_id = 'old'").first()).n, 0);
    await db.prepare("DELETE FROM deliveries").run();
    await db.prepare("DELETE FROM broadcasts WHERE id IN ('orphan', 'recent')").run();
    ok("fan-out: a channel removed by hand is ignored; broadcasts older than 7 days are cleaned up");
  }

  // The digest's cleanup ends finished watches, except for posts whose alert can still be edited
  // (delivered within 48 hours), and their crosspost copies.
  {
    const keys = ["post:us:prune-alerted", "post:eu:prune-copy", "post:us:prune-old"];
    await db.batch([
      ...keys.map(k => db.prepare(`INSERT INTO documents (key, kind, source, url, title, author, body, status, watch_tier, watch_until)
        VALUES (?, 'post', 'Blue Post (US)', 'https://x', 'T', 'Kaivax', 'baseline', 'ok', 2, datetime('now', '-1 day'))`).bind(k)),
      db.prepare(`INSERT INTO events (id, doc_key, kind, source, title, url, author, content, state, duplicate_of) VALUES
        ('post:us:prune-alerted@new', 'post:us:prune-alerted', 'new', 's', 'T', 'u', 'a', 'x', 'done', NULL),
        ('post:eu:prune-copy@new', 'post:eu:prune-copy', 'new', 's', 'T', 'u', 'a', 'x', 'duplicate', 'post:us:prune-alerted@new'),
        ('post:us:prune-old@new', 'post:us:prune-old', 'new', 's', 'T', 'u', 'a', 'x', 'done', NULL)`),
      db.prepare(`INSERT INTO alert_messages (alert_id, webhook_id, message_id, channel_id, created_at) VALUES
        ('post:us:prune-alerted@new', '', '1', '100', datetime('now', '-1 hour')), ('post:us:prune-old@new', '', '2', '100', datetime('now', '-49 hours'))`)
    ]);
    await db.prepare("DELETE FROM kv WHERE key IN ('digest:last', 'digest:inflight')").run();
    assert.equal((await call("/run-digest")).status, 200);
    const kept = [];
    for (const k of keys) { const d = await doc(k); kept.push([d.watch_tier, d.body]); }
    assert.deepEqual(kept, [[2, "baseline"], [2, "baseline"], [0, null]]);
    await db.batch([
      db.prepare("DELETE FROM documents WHERE key LIKE 'post:__:prune-%'"),
      db.prepare("DELETE FROM events WHERE doc_key LIKE 'post:__:prune-%'"),
      db.prepare("DELETE FROM alert_messages WHERE alert_id LIKE 'post:__:prune-%'")
    ]);
    ok("cleanup keeps the baseline of a post whose alert can still be edited, and of its copies");
  }

  // A critical thread opener whose title doesn't look operational is watched for edits anyway.
  {
    const downtime = forumPost({ region: "us", categoryId: 348, title: "Addressing tonight's downtime", text: "Realms are offline for emergency work.", topicId: 9200 });
    world.usTracker = [...world.usTracker, downtime];
    await poll(); await settle();
    const d = await doc(`post:us:${downtime.id}`);
    assert.equal((await events(`doc_key = 'post:us:${downtime.id}'`))[0].critical, 1);
    assert.equal(d.watch_tier, 2, "critical opener promoted to the Blue Post thread tier");
    assert.ok(d.watch_until > new Date().toISOString().slice(0, 10));
    ok("a critical thread opener with an unusual title is watched for edits");
  }

  // A moderator notice that no listing marked as one (search results carry no post type) is seen, never triaged.
  {
    // A thread opener with an operational title starts watched: the notice stops that too. An empty one (a small action) isn't retried.
    const merged = forumPost({ region: "us", categoryId: 348, title: "Realm maintenance", text: "28 posts were merged into an existing topic: Character Gone", topicId: 9300 });
    const closed = forumPost({ region: "us", categoryId: 348, title: "Realm downtime", text: "x", topicId: 9301, postNumber: 2 });
    world.posts[`us:${merged.id}`].post_type = 2;
    Object.assign(world.posts[`us:${closed.id}`], { post_type: 3, cooked: "" });
    // The post can't be fetched at all: its teaser, in Discourse's own wording, is enough to skip it.
    const down = forumPost({ region: "us", categoryId: 348, title: "Server outage", text: "2 posts were merged into an existing topic: Character Gone", topicId: 9302, postNumber: 2 });
    down.excerpt = "2 posts were merged into an existing topic: Character Gone";
    world.postFail[`us:${down.id}`] = 99;
    world.usTracker = [...world.usTracker, merged, closed, down];
    await poll(); await settle();
    for (const p of [merged, closed, down]) {
      const d = await doc(`post:us:${p.id}`);
      assert.deepEqual([d.status, d.watch_tier, (await events(`doc_key = 'post:us:${p.id}'`)).length], ["ok", 0, 0], p.title);
    }
    world.postFail[`us:${down.id}`] = 0;
    ok("a moderator notice (from the post's own JSON, or its teaser when the post won't load) makes no event");
  }

  console.log(`\n${passed} integration scenarios passed`);
} finally {
  await mf.dispose();
}
