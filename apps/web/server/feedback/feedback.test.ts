/**
 * In-app feedback — the request path with the REAL session + same-origin guard
 * (dev-session cookie) and an injected store, plus the pure payload/validation
 * rules and the EN/ES copy. Postgres/RLS behaviour: feedbackPg.test.ts.
 * Run: pnpm test:feedback
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, mintDevSessionCookie, type AuthenticatedUser } from "../identity";
import { authorizeDataRequest } from "../identity/dataRouteAuth";
import { handleFeedback, type FeedbackDeps } from "./api";
import { browserFamily, buildRecord, cleanRoute, parseFeedback, type FeedbackRecord } from "./feedback";
import { buildFeedbackPayload, messageProblem, sectionForSpace, MAX_FEEDBACK_CHARS } from "../../lib/feedback/payload";
import { dict } from "../../lib/i18n";

const APP = "https://app.xaviour.ai";
const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** Captures what would be persisted, for whom. */
function harness(over: Partial<FeedbackDeps> = {}) {
  const saved: { user: AuthenticatedUser; rec: FeedbackRecord }[] = [];
  const deps: FeedbackDeps = {
    authorize: authorizeDataRequest,
    insert: async (user, rec) => { saved.push({ user, rec }); return { id: "fb-1" }; },
    locale: async () => "es-ES",
    buildSha: () => "a1b2c3d",
    ...over,
  };
  return { deps, saved };
}
let cookie = "";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${APP}/api/feedback`, { method: "POST", headers: { "content-type": "application/json", origin: APP, "user-agent": CHROME_UA, cookie: `${DEV_SESSION_COOKIE}=${cookie}`, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const good = { type: "bug", message: "The Tidy card said 0 but then showed 12.", includeContext: true, context: { section: "tidy", route: "/", platform: "desktop" } };

before(async () => { injectKekForTests(randomBytes(32)); cookie = await mintDevSessionCookie("a"); });

describe("POST /api/feedback", () => {
  it("an authenticated same-origin submission is stored for the SESSION user with safe, server-derived context", async () => {
    const h = harness();
    const res = await handleFeedback(post(good), h.deps);
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(h.saved.length, 1);
    assert.equal(h.saved[0]!.user.userId, "dev-user-a");
    assert.deepEqual(h.saved[0]!.rec, { type: "bug", message: good.message, contextIncluded: true, section: "tidy", route: "/", locale: "es-ES", buildSha: "a1b2c3d", clientPlatform: "desktop", browserFamily: "chrome" });
  });
  it("rejects an unauthenticated request (401) and a cross-origin one (403) before reading the body", async () => {
    const h = harness();
    assert.equal((await handleFeedback(post(good, { cookie: "" }), h.deps)).status, 401);
    assert.equal((await handleFeedback(post(good, { origin: "https://evil.example" }), h.deps)).status, 403);
    assert.equal((await handleFeedback(post(good, { cookie: `${DEV_SESSION_COOKIE}=forged` }), h.deps)).status, 401);
    assert.equal(h.saved.length, 0);
  });
  it("rejects an invalid type, an empty message and an over-long message", async () => {
    const h = harness();
    assert.equal((await handleFeedback(post({ ...good, type: "praise" }), h.deps)).status, 400);
    assert.equal((await handleFeedback(post({ ...good, message: "   " }), h.deps)).status, 400);
    const long = await handleFeedback(post({ ...good, message: "x".repeat(MAX_FEEDBACK_CHARS + 1) }), h.deps);
    assert.equal(long.status, 400);
    assert.deepEqual(await long.json(), { error: "message_too_long" });
    assert.equal((await handleFeedback(post({ ...good, message: "é".repeat(MAX_FEEDBACK_CHARS) }), h.deps)).status, 201, "exactly the limit is fine");
    assert.equal((await handleFeedback(post("not json"), h.deps)).status, 400);
    assert.equal((await handleFeedback(post({ ...good, message: "y".repeat(20_000) }), h.deps)).status, 413);
    assert.equal(h.saved.length, 1);
  });
  it("a client cannot choose the tenant or user, or smuggle email content: unknown fields are rejected outright", async () => {
    const h = harness();
    for (const extra of [{ tenantId: "t-g-victim" }, { userId: "u-g-victim" }, { tenant_id: "t-x" }, { subject: "Re: invoice" }, { body: "Dear…" }]) {
      assert.equal((await handleFeedback(post({ ...good, ...extra }), h.deps)).status, 400, JSON.stringify(extra));
    }
    assert.equal((await handleFeedback(post({ ...good, context: { ...good.context, emailSubject: "x" } }), h.deps)).status, 400);
    assert.equal((await handleFeedback(post({ ...good, context: { ...good.context, section: "inbox-thread-123" } }), h.deps)).status, 400);
    assert.equal(h.saved.length, 0);
  });
  it("context OFF stores only the basics — no section, route, locale, build, platform or browser", async () => {
    const h = harness();
    await handleFeedback(post({ type: "idea", message: "Dark mode please", includeContext: false, context: good.context }), h.deps);
    assert.deepEqual(h.saved[0]!.rec, { type: "idea", message: "Dark mode please", contextIncluded: false, section: null, route: null, locale: null, buildSha: null, clientPlatform: null, browserFamily: null });
  });
  it("the response never echoes the message; store failures are a fixed 500 and rate limits a 429", async () => {
    const res = await handleFeedback(post({ ...good, message: "<script>alert(1)</script>" }), harness().deps);
    assert.doesNotMatch(await res.text(), /script|alert/);
    const { FeedbackRateLimited } = await import("./feedback");
    assert.equal((await handleFeedback(post(good), harness({ insert: async () => { throw new FeedbackRateLimited("x"); } }).deps)).status, 429);
    const orig = console.error; console.error = () => undefined;
    try { assert.deepEqual(await (await handleFeedback(post(good), harness({ insert: async () => { throw new Error("db down with secret detail"); } }).deps)).json(), { error: "internal_error" }); }
    finally { console.error = orig; }
  });
});

describe("feedback validation and payload", () => {
  it("routes keep the path only; anything with ids, queries or odd characters is dropped", () => {
    assert.equal(cleanRoute("/"), "/");
    assert.equal(cleanRoute("/?thread=18f2a#msg"), "/");
    assert.equal(cleanRoute("/film"), "/film");
    assert.equal(cleanRoute("/<script>"), null);
    assert.equal(cleanRoute("https://evil.example/"), null);
  });
  it("control characters are stripped; HTML stays inert text (never rendered)", () => {
    const p = parseFeedback({ type: "other", message: "a\u0000b\u0007c\n<b>d</b>", includeContext: false });
    assert.ok(p.ok);
    assert.equal(p.value.message, "abc\n<b>d</b>");
  });
  it("the browser family is derived on the server from the User-Agent", () => {
    assert.equal(browserFamily(CHROME_UA), "chrome");
    assert.equal(browserFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"), "safari");
    assert.equal(browserFamily("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0"), "edge");
    assert.equal(browserFamily(null), "other");
  });
  it("the client payload carries section/route/platform only with context ON, and never a query string", () => {
    const env = { section: sectionForSpace("activity"), pathname: "/?focus=abc", isMobile: true };
    assert.deepEqual(buildFeedbackPayload({ type: "confusing", message: "  hmm  ", includeContext: true }, env), { type: "confusing", message: "hmm", includeContext: true, context: { section: "tidy", route: "/", platform: "mobile" } });
    assert.deepEqual(buildFeedbackPayload({ type: "confusing", message: "hmm", includeContext: false }, env), { type: "confusing", message: "hmm", includeContext: false });
    assert.equal(sectionForSpace("today"), "today");
    assert.equal(sectionForSpace("something-else"), "other");
    assert.equal(messageProblem(" "), "required");
    assert.equal(messageProblem("x".repeat(MAX_FEEDBACK_CHARS + 1)), "tooLong");
  });
  it("record building ignores a bad build sha and keeps the allow-listed locale", () => {
    const p = parseFeedback(good); assert.ok(p.ok);
    assert.equal(buildRecord(p.value, { locale: "en-IE", buildSha: "not-a-sha", userAgent: null }).buildSha, null);
    assert.equal(buildRecord(p.value, { locale: "en-IE", buildSha: "d34051b", userAgent: null }).locale, "en-IE");
  });
});

describe("feedback copy", () => {
  it("English: entry, types and success state", () => {
    const f = dict("en").feedback;
    assert.equal(f.entry, "Send feedback");
    assert.deepEqual(f.types, { bug: "Bug", idea: "Idea", confusing: "Confusing", other: "Other" });
    assert.equal(f.includeContext, "Include current screen context");
    assert.equal(f.sent, "Thanks — your feedback has been sent.");
  });
  it("Spanish: entry, types and success state", () => {
    const f = dict("es").feedback;
    assert.equal(f.entry, "Enviar comentarios");
    assert.deepEqual(f.types, { bug: "Error", idea: "Idea", confusing: "Confuso", other: "Otro" });
    assert.equal(f.sent, "Gracias — hemos recibido tus comentarios.");
    assert.doesNotMatch(JSON.stringify(f), /\b(Send|Thanks|Include|Cancel)\b/);
  });
});
