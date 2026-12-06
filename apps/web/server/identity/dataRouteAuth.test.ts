/**
 * Phase 2D gate: /api/data serves the web app (session cookie) and the native
 * app (opaque mobile bearer) through ONE authorization seam and ONE state.
 * Pins: cookie behaviour is unchanged (same-origin guard on mutations, 401
 * without a session); a valid bearer reads its own snapshot; a bearer never
 * reaches another tenant's state; an invalid, revoked or expired bearer is a
 * 401; a cross-origin browser mutation stays a 403 whatever credential it
 * carries; Review's second confirmation is still the only rule path for a
 * native caller; and the durable state a native answer touches is the very
 * state the web reads back.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, mintDevSessionCookie, type AuthenticatedUser } from "./index";
import { MemoryMobileSessionStore, MobileSessions, MOBILE_SESSION_TTL_MS, injectMobileSessionsForTests } from "./mobileSessions";
import { authorizeDataRequest } from "./dataRouteAuth";
import * as store from "../pipeline/store";
import type { Snapshot } from "../pipeline/store";
import { StaleReviewError } from "../pipeline/reviewErrors";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.XAVIOUR_STATE = "json"; // durable-state handles without Postgres (same as tidyStart.test.ts)
// The JSON state adapter writes `.xaviour-cache` under cwd; run in a scratch dir so the test never
// touches the developer's local cache and every run starts from empty durable state.
const originalCwd = process.cwd();
process.chdir(mkdtempSync(join(tmpdir(), "xaviour-dataroute-")));
const IOS_CLIENT = "123456789012-testclientid.apps.googleusercontent.com";
const APP = "https://app.xaviour.ai";
const alpha: AuthenticatedUser = { tenantId: "t-2d-a", userId: "u-2d-a", sessionId: "s-a" };
const beta: AuthenticatedUser = { tenantId: "t-2d-b", userId: "u-2d-b", sessionId: "s-b" };

let now = Date.now();
let sessions: MobileSessions;

const get = (headers: Record<string, string>) => new Request(`${APP}/api/data`, { headers });
const post = (headers: Record<string, string>) =>
  new Request(`${APP}/api/data`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ method: "prefsList", args: [] }) });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const cookie = (value: string) => ({ cookie: `${DEV_SESSION_COOKIE}=${value}` });

/** The smallest snapshot the Review / Waiting / Tidy mutators accept. */
function snapshotFor(user: AuthenticatedUser): Snapshot {
  return {
    connected: true,
    user: { firstName: user.userId, fullName: user.userId, initials: "U" },
    summary: { dayLabel: "Today", messagesUnderstood: 1, handledQuietly: 0, agentStatus: "ok" },
    decisions: [],
    waiting: [{
      waitingId: `w-${user.userId}`, direction: "owed_to_you", state: "watching", aging: "calm",
      counterpart: { personId: "p", name: "Pat", role: "", initials: "P" }, subject: "Deck", narrative: "",
      waitingSince: new Date().toISOString(), nextStep: { at: new Date().toISOString(), description: "" }, draftedNudge: "",
      sourceRef: { providerMessageId: "m", providerConversationId: "c", sender: "pat@example.com", receivedAt: new Date().toISOString() },
    }],
    review: [{
      reviewId: `r-${user.userId}`, state: "open", subject: "Weekly digest", reason: "", question: "Is this for you?", narrative: "",
      confidence: 50, evidence: "", learnable: true,
      choices: [{ key: "needs_me", label: "Needs me", lead: "", detail: "" }, { key: "just_fyi", label: "Just FYI", lead: "", detail: "" }],
      sourceRef: { providerMessageId: "m1", providerConversationId: "c1", sender: "digest@example.com", receivedAt: new Date().toISOString() },
    }],
    corrections: [], people: [], activity: [],
    tidy: { itemsUnderstood: 0, safeToTidy: 0, items: [], categories: [], examples: [], recurring: [], protectedGroups: [], continuousTidy: false },
    signals: [],
    calendar: { dayLabel: "Today", headline: "", summary: "", items: [], whyNote: "" },
  };
}

describe("/api/data authorization seam", () => {
  before(async () => {
    injectKekForTests(randomBytes(32));
    process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID = IOS_CLIENT;
    process.env.XAVIOUR_VAULT = "memory";
    sessions = new MobileSessions(new MemoryMobileSessionStore(), () => now);
    injectMobileSessionsForTests(sessions);
  });
  after(() => {
    injectMobileSessionsForTests(null);
    delete process.env.XAVIOUR_IOS_OAUTH_CLIENT_ID;
    process.chdir(originalCwd);
  });

  // 1. cookie behaviour unchanged
  it("cookie: a signed dev-session cookie reads and mutates from our own origin; no cookie is a 401", async () => {
    const c = await mintDevSessionCookie("a");
    const read = await authorizeDataRequest(get(cookie(c)), { mutation: false });
    assert.ok("user" in read && read.user.userId === "dev-user-a" && read.transport === "cookie");
    const write = await authorizeDataRequest(post({ ...cookie(c), origin: APP }), { mutation: true });
    assert.ok("user" in write && write.user.userId === "dev-user-a");
    const anon = await authorizeDataRequest(get({}), { mutation: false });
    assert.ok("error" in anon && anon.error.status === 401);
    const forged = await authorizeDataRequest(get(cookie("not-a-signed-value")), { mutation: false });
    assert.ok("error" in forged && forged.error.status === 401, "a tampered cookie is anonymous, never a fallback");
  });

  // 2. valid mobile bearer reads its own snapshot
  it("bearer: a live opaque session resolves to its own tenant/user on read and write", async () => {
    const s = await sessions.mint(alpha);
    const read = await authorizeDataRequest(get(bearer(s.token)), { mutation: false });
    assert.ok("user" in read);
    assert.deepEqual([read.user.tenantId, read.user.userId, read.transport], [alpha.tenantId, alpha.userId, "bearer"]);
    const write = await authorizeDataRequest(post(bearer(s.token)), { mutation: true });
    assert.ok("user" in write && write.user.tenantId === alpha.tenantId, "no Origin on a native POST is not a browser: allowed");
  });

  // 3. bearer cannot reach another tenant
  it("bearer: alpha's session never resolves to beta, and the snapshots behind them are separate", async () => {
    const a = await sessions.mint(alpha);
    const b = await sessions.mint(beta);
    const ra = await authorizeDataRequest(get(bearer(a.token)), { mutation: false });
    const rb = await authorizeDataRequest(get(bearer(b.token)), { mutation: false });
    assert.ok("user" in ra && "user" in rb);
    assert.notEqual(ra.user.tenantId, rb.user.tenantId);
    store._setSnapshotForTests(ra.user, snapshotFor(alpha));
    store._setSnapshotForTests(rb.user, snapshotFor(beta));
    assert.equal(store.readState(ra.user).snapshot?.review[0]?.reviewId, "r-u-2d-a");
    assert.equal(store.readState(rb.user).snapshot?.review[0]?.reviewId, "r-u-2d-b");
    // Beta's session naming alpha's review id is a stale-card 409, not a cross-tenant read.
    assert.throws(() => store.answerReview(rb.user, "r-u-2d-a", "needs_me"), StaleReviewError);
  });

  // 4. invalid / revoked / expired bearer
  it("bearer: malformed, unknown, revoked and expired tokens are all 401 — no anonymous fallback", async () => {
    const s = await sessions.mint(alpha);
    for (const token of ["nonsense", `xms_${"z".repeat(43)}`, s.token.slice(0, -1) + "!"]) {
      const r = await authorizeDataRequest(get(bearer(token)), { mutation: false });
      assert.ok("error" in r && r.error.status === 401, `refused: ${token.slice(0, 8)}`);
    }
    now += MOBILE_SESSION_TTL_MS + 1;
    const expired = await authorizeDataRequest(get(bearer(s.token)), { mutation: false });
    assert.ok("error" in expired && expired.error.status === 401, "expired");
    now -= MOBILE_SESSION_TTL_MS + 1;
    assert.ok("user" in (await authorizeDataRequest(get(bearer(s.token)), { mutation: false })));
    await sessions.revoke(s.token);
    const revoked = await authorizeDataRequest(get(bearer(s.token)), { mutation: false });
    assert.ok("error" in revoked && revoked.error.status === 401, "revoked");
    const revokedWrite = await authorizeDataRequest(post(bearer(s.token)), { mutation: true });
    assert.ok("error" in revokedWrite && revokedWrite.error.status === 401);
  });

  // 5. browser cross-origin mutation stays blocked
  it("mutation: a foreign or null Origin is refused before identity, with a cookie OR a bearer", async () => {
    const c = await mintDevSessionCookie("a");
    const s = await sessions.mint(alpha);
    for (const origin of ["https://evil.example", "null"]) {
      const viaCookie = await authorizeDataRequest(post({ ...cookie(c), origin }), { mutation: true });
      assert.ok("error" in viaCookie && viaCookie.error.status === 403, `cookie + ${origin}`);
      const viaBearer = await authorizeDataRequest(post({ ...bearer(s.token), origin }), { mutation: true });
      assert.ok("error" in viaBearer && viaBearer.error.status === 403, `bearer + ${origin}`);
    }
    const crossSite = await authorizeDataRequest(post({ ...cookie(c), "sec-fetch-site": "cross-site" }), { mutation: true });
    assert.ok("error" in crossSite && crossSite.error.status === 403);
    // Reads carry no guard (GET is side-effect free for state); the 403 is a mutation rule only.
    assert.ok("user" in (await authorizeDataRequest(get({ ...cookie(c), origin: "https://evil.example" }), { mutation: false })));
  });

  // 6. + 7. same confirmation gates, same persisted state
  it("native answer: answering a Review card records the correction only; a rule needs the explicit second confirmation; the web reads the same state back", async () => {
    const s = await sessions.mint(alpha);
    const native = await authorizeDataRequest(post(bearer(s.token)), { mutation: true });
    assert.ok("user" in native);
    await store.ensureEnv(native.user, null);
    store._setSnapshotForTests(native.user, snapshotFor(alpha));
    const env = store.envForUser(native.user);
    const rulesBefore = env.prefs.listRules().length;
    assert.equal(rulesBefore, 0, "fresh durable state (scratch cache dir)");

    // First confirmation (the tap on a choice): the card is answered, nothing is learned.
    const answered = store.answerReview(native.user, "r-u-2d-a", "needs_me");
    assert.equal(answered.state, "answered");
    assert.equal(env.prefs.listRules().length, rulesBefore, "no rule from the first confirmation");
    // The web's cookie session for the same identity sees the answered card — one persisted state.
    const web: AuthenticatedUser = { ...alpha, sessionId: "browser-tab" };
    assert.equal(store.readState(web).snapshot?.review[0]?.state, "answered");
    assert.equal(store.readState(web).snapshot?.corrections.length, 1);
    // Waiting: a native nudge is the web's nudged row.
    assert.equal(store.sendNudge(native.user, "w-u-2d-a").state, "nudged");
    assert.equal(store.readState(web).snapshot?.waiting[0]?.state, "nudged");
    // Second confirmation is the only rule path, for the native caller exactly as for the web.
    const learned = store.learnFromReview(native.user, "r-u-2d-a", "needs_me");
    assert.equal(learned.learned, true);
    assert.equal(env.prefs.listRules().length, rulesBefore + 1);
    assert.equal(env.prefs.listRules().at(-1)?.source, "review_learn_confirmed");
    // A card that is not in the snapshot cannot be learned from (stale → 409 path).
    assert.throws(() => store.learnFromReview(native.user, "r-unknown", "needs_me"), StaleReviewError);
  });
});
