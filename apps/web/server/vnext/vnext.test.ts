/**
 * vNext web gate, authentication and per-user isolation (server/vnext/gate.ts, http.ts). No database: each user's
 * system is built from synthetic stored data by the real builder (vnext/src/api/storedSystem.ts). Sessions are real
 * signed dev cookies, so identity goes through the app's own resolver. Users a and b share one tenant on purpose: the
 * hardest case for isolation (tenant row security alone cannot tell them apart).
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildStoredSystem, type StoredData } from "../../../../vnext/src/api/storedSystem.ts";
import type { StoredEvent } from "../../../../vnext/src/shadow/store.ts";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser, type AuthenticatedUser } from "../identity";
import type { UserSystem } from "./data";
import { engineSendPort } from "./engineSendPort";
import { allowedPairs, betaOpen, isDeployed, vnextAllowed, vnextFeatureOn } from "./gate";
import { betaCap, enrollPageHtml, isInternalIdentity, WELCOME_EMAIL } from "./beta";
import { handleVnextAsset, handleVnextEnroll, handleVnextPage, pageHtml } from "./httpPages";
import type { ComposeRequest } from "../../../../vnext/src/api/compose.ts";
import { handleVnextApi, handleVnextOptions, layoutKeyOf, type VnextDeps } from "./http";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = "http://localhost:3000";
const NOW = Date.parse("2026-10-05T09:05:00.000Z");
const TENANT = "dev-tenant-1";
const A: AuthenticatedUser = { tenantId: TENANT, userId: "dev-user-a", sessionId: "s-a" };
const B: AuthenticatedUser = { tenantId: TENANT, userId: "dev-user-b", sessionId: "s-b" };
const ON_BOTH = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-a, ${TENANT}:dev-user-b` };
const ON_B_ONLY = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-b` };

/** Stored data for one user: human messages Xaviour could not read (Decide) and a promotion (Tidy). Distinct per tag. */
function storedFor(user: AuthenticatedUser, tag: string, humans: number): StoredData {
  const ev = (n: number, from: string, title: string, category: string): StoredEvent => ({
    id: `evt-${n}`, dedupeKey: `k-${tag}-${n}`, category, deletedAt: null,
    event: {
      tenantId: user.tenantId, userId: "", source: "gmail", type: "message.received",
      providerRef: { connector: "gmail", accountId: `acc-${tag}`, objectId: `gm${tag}${n}0f3a`, containerId: `th${tag}${n}9b2c`, revision: "1" },
      occurredAt: `2026-10-04T09:0${n}:00.000Z`,
      meta: { author: from, participants: [`${tag}@self.example`], title, tokens: [], links: [], attachmentNames: [] },
    },
  });
  const events = Array.from({ length: humans }, (_, i) => ev(i + 1, `person${i}@${tag}-co.example`, `${tag} contract question ${i + 1}`, "human"));
  events.push(ev(humans + 1, `news@${tag}-shop.example`, `${tag} weekly deals`, "promo"));
  return { events, items: [], evidence: [], cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: "2026-10-05T09:00:00.000Z", verifiedUntil: "2026-10-05T09:20:00.000Z", lastError: null, reauthRequired: false } };
}

let cookieA = "";
let cookieB = "";
before(async () => {
  injectKekForTests(randomBytes(32));
  cookieA = await mintDevSessionCookie("a");
  cookieB = await mintDevSessionCookie("b");
});

/** Deps over the real resolvers and per-user systems; `loads` records whose data was loaded. */
function harness(env: Record<string, string | undefined> = ON_BOTH, beta: { enrolled?: Set<string>; seats?: number } = {}) {
  const systems = new Map<string, UserSystem>();
  const loads: string[] = [];
  const enrolledSet = beta.enrolled ?? new Set<string>();
  let seats = beta.seats ?? 0;
  const deps: VnextDeps = {
    env, apiUser: resolveUser, pageUser: (r) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")),
    load: async (u) => {
      loads.push(`${u.tenantId}:${u.userId}`);
      const key = `${u.tenantId}|${u.userId}`;
      if (!systems.has(key)) {
        const tag = u.userId === "dev-user-a" ? "alpha" : "bravo";
        const session = { tenantId: u.tenantId, userId: u.userId };
        systems.set(key, { session, sys: buildStoredSystem({ session, accountId: `acc-${tag}`, accountEmail: `${tag}@self.example`, now: new Date(NOW).toISOString(), data: storedFor(u, tag, tag === "alpha" ? 3 : 1) }) });
      }
      return systems.get(key)!;
    },
    sendPort: (u) => engineSendPort(u, null), prepare: async () => "skipped" as const, recovery: () => ({ resolve: async (_s: string, sends: { id: string }[]) => ({ outcomes: sends.map((x) => ({ id: x.id, as: "failed" as const })), refused: [] }) }), sync: async () => ({ state: "idle" as const, checkedAt: null, lastError: null, firstRead: false, since: null, progress: null, backfillComplete: true }), journal: () => ({ appendAction: async () => ({ id: "", seq: 0 }), recordLiveResolution: async () => {} }), now: () => NOW, webDir: path.resolve(here, "../../../../vnext/web"),
    enrolled: async (u) => enrolledSet.has(`${u.tenantId}:${u.userId}`),
    seatsUsed: async () => seats,
    enroll: async (u) => { const key = `${u.tenantId}:${u.userId}`; if (enrolledSet.has(key)) return { ok: true, created: false, seatsUsed: seats }; const cap = betaCap(env); if (seats >= cap) return { ok: false, reason: "full" as const, seatsUsed: seats }; enrolledSet.add(key); seats += 1; return { ok: true, created: true, seatsUsed: seats }; },
  };
  return { deps, loads };
}

const cookieOf = (who: "a" | "b" | null) => (who === "a" ? cookieA : who === "b" ? cookieB : null);
function req(method: string, url: string, who: "a" | "b" | null, body?: unknown, headers: Record<string, string> = {}): Request {
  const c = cookieOf(who);
  return new Request(APP + url, {
    method,
    headers: { ...(c ? { cookie: `${DEV_SESSION_COOKIE}=${c}` } : {}), ...(body !== undefined ? { "content-type": "application/json", origin: APP } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}
type Card = { situationId: string; version: number; title: string; section: string; primaryAction: { action: string } | null; secondaryActions: { action: string }[]; correctionOptions: { correction: string }[] };
async function canvas(deps: VnextDeps, who: "a" | "b") {
  const r = await handleVnextApi(req("GET", "/api/vnext/situations", who), deps);
  assert.equal(r.status, 200);
  return (await r.json()) as { header: { projectionVersion: number; now: string }; situations: Card[] };
}
const stable = (c: { header: { now: string }; situations: Card[] }) => JSON.stringify(c.situations);

describe("vNext gate (server-side, session only)", () => {
  it("is off by default and unless the flag is exactly 'true'", () => {
    assert.equal(vnextFeatureOn({}), false);
    assert.equal(vnextFeatureOn({ XAVIOUR_VNEXT_ENABLED: "1" }), false);
    assert.equal(vnextFeatureOn({ XAVIOUR_VNEXT_ENABLED: "TRUE" }), false);
    assert.equal(vnextFeatureOn({ XAVIOUR_VNEXT_ENABLED: "true" }), true);
    for (const name of ["local", "test"]) assert.equal(isDeployed({ XAVIOUR_ENV: name }), false, name);
  });

  it("deployed (production or any non-local env, or a deployed database): a single-user beta, or off for everyone", () => {
    const one = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "t-g-abc:u-g-abc" };
    for (const env of [{ XAVIOUR_ENV: "production" }, { XAVIOUR_ENV: "prod" }, { XAVIOUR_ENV: "dev" }, { XAVIOUR_ENV: "staging" }, { XAVIOUR_DB_HOST: "db.example.internal" }]) {
      assert.equal(isDeployed(env), true, JSON.stringify(env));
      assert.equal(vnextAllowed({ tenantId: "t-g-abc", userId: "u-g-abc", sessionId: "s" }, { ...one, ...env }), true, "the one allow-listed user");
      assert.equal(vnextAllowed({ tenantId: "t-g-xyz", userId: "u-g-xyz", sessionId: "s" }, { ...one, ...env }), false, "anyone else: 404");
      assert.equal(vnextFeatureOn({ ...env, XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "t-g-abc:u-g-abc,t-g-xyz:u-g-xyz" }), false, "a widened list fails closed");
      assert.equal(vnextFeatureOn({ ...env, XAVIOUR_VNEXT_ENABLED: "true" }), false, "an empty list: off");
      assert.equal(vnextFeatureOn({ ...env, XAVIOUR_VNEXT_ALLOWED_USERS: "t-g-abc:u-g-abc" }), false, "no flag: off");
    }
  });

  it("allows only an exact (tenant, user) pair from the list; never a user id alone, a wildcard or no session", () => {
    assert.equal(vnextAllowed(B, ON_B_ONLY), true);
    assert.equal(vnextAllowed(A, ON_B_ONLY), false, "same tenant, not listed");
    assert.equal(vnextAllowed({ ...B, tenantId: "other-tenant" }, ON_B_ONLY), false, "same user id in another tenant");
    assert.equal(vnextAllowed(null, ON_B_ONLY), false);
    assert.equal(vnextAllowed(B, { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "dev-user-b" }), false, "a user id alone never matches");
    assert.equal(vnextAllowed(B, { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "*, dev-tenant-1:*, :dev-user-b" }), false);
    assert.deepEqual([...allowedPairs({ XAVIOUR_VNEXT_ALLOWED_USERS: " a:b ,, *, c:d:e " })], ["a:b"]);
  });
});

describe("vNext routes when the gate is closed", () => {
  it("flag off: every vNext route is 404 for everyone, even a listed user, and no data is loaded", async () => {
    const { deps, loads } = harness({ XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-b` });
    for (const r of [
      await handleVnextPage(req("GET", "/vnext", "b"), deps), await handleVnextAsset(req("GET", "/vnext/assets/app.js", "b"), "app.js", deps),
      await handleVnextApi(req("GET", "/api/vnext/situations", "b"), deps), await handleVnextApi(req("GET", "/api/vnext/session", "b"), deps),
      await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", { action: "mark_read", version: 1 }), deps),
    ]) assert.equal(r.status, 404);
    const root = await handleVnextPage(req("GET", "/", "b"), deps, { root: true });
    assert.equal(root.status, 303); assert.equal(root.headers.get("location"), "/classic", "the root never 404s: gate off → the classic app");
    assert.deepEqual(loads, []);
    assert.equal(handleVnextOptions().status, 404, "no preflight reveals the routes");
  });

  it("no session: the API is 401, the page sends you to sign in, assets are 404; nothing is loaded", async () => {
    const { deps, loads } = harness(ON_B_ONLY);
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", null), deps)).status, 401);
    const page = await handleVnextPage(req("GET", "/", null), deps, { root: true });
    assert.equal(page.status, 303); assert.equal(page.headers.get("location"), "/", "a stale cookie: back to the landing");
    assert.match(page.headers.get("set-cookie") ?? "", /xav_session=;.*Max-Age=0/, "with the stale session cookie cleared, so / renders the landing instead of looping");
    const old = await handleVnextPage(req("GET", "/vnext", null), deps);
    assert.equal(old.status, 303); assert.equal(old.headers.get("location"), "/", "/vnext is a redirect to / for everyone");
    assert.equal((await handleVnextAsset(req("GET", "/vnext/assets/app.js", null), "app.js", deps)).status, 404);
    assert.deepEqual(loads, []);
  });

  it("signed in but not on the list (a user of the same tenant): 404 on every route, nothing loaded", async () => {
    const { deps, loads } = harness(ON_B_ONLY);
    const root = await handleVnextPage(req("GET", "/", "a"), deps, { root: true });
    assert.equal(root.status, 303); assert.equal(root.headers.get("location"), "/classic", "not on the list, beta closed: the classic app, never a blank 404 on /");
    for (const r of [
      await handleVnextAsset(req("GET", "/vnext/assets/canvas.css", "a"), "canvas.css", deps),
      await handleVnextApi(req("GET", "/api/vnext/session", "a"), deps), await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps),
      await handleVnextApi(req("GET", "/api/vnext/situations/sit-1", "a"), deps),
      await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "a", { action: "mark_read", version: 1 }), deps),
      await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/correction", "a", { correction: "this_is_mine", version: 1 }), deps),
    ]) assert.equal(r.status, 404);
    assert.deepEqual(loads, []);
  });
});

describe("vNext for an allowed user", () => {
  it("Orbit: Ask answers from the verified state for the allowed user only; the composer stops at review and names sends as off", async () => {
    const { deps } = harness(ON_B_ONLY);
    const ask = await handleVnextApi(req("POST", "/api/vnext/ask", "b", { question: "What am I waiting on?", space: "Waiting" }), deps);
    assert.equal(ask.status, 200);
    const a = await ask.json() as { intent: string; text: string; cards: unknown[] };
    assert.equal(a.intent, "waiting"); assert.ok(typeof a.text === "string" && a.text.length > 0);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/ask", "b", { question: "" }), deps)).status, 400);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/ask", "a", { question: "hi" }), deps)).status, 404, "not on the list: as if absent");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/ask", null, { question: "hi" }), deps)).status, 401);
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/ask", "b"), deps)).status, 405, "no GET surface");
    // The composer: no model → 503 with a reason; a shaped draft is returned for review only, sends named as off.
    const noModel = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { to: "x", intent: "say hello" }), { ...deps, compose: async () => ({ ok: false, error: "no_model" as const }) });
    assert.equal(noModel.status, 503);
    const shaped = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { to: "x", intent: "say hello" }), { ...deps, compose: async () => ({ ok: true as const, draft: { subject: "Hello", body: "Hi there" } }) });
    assert.equal(shaped.status, 200);
    assert.deepEqual(await shaped.json(), { draft: { subject: "Hello", body: "Hi there" }, sendsEnabled: false });
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose", "b", { intent: "" }), deps)).status, 400);
    // The composer's send: both steps are routed with the operator switch read from the environment; bodies are bounded first.
    const seen: string[] = [];
    const sendDeps: VnextDeps = { ...deps, prepareSend: async (_u, _l, r, enabled) => { seen.push(`prepare:${r.subject}:${enabled}`); return { status: 200, body: { review: { subject: r.subject } } }; }, confirmSend: async (_u, r, enabled) => { seen.push(`send:${r.draftId}:${enabled}`); return { status: enabled ? 200 : 409, body: { enabled } }; } };
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/prepare", "b", { recipients: [], subject: "x", body: "y" }), sendDeps)).status, 400, "no recipients");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/prepare", "b", { recipients: [{ address: "a@b.io" }], subject: "Hello", body: "Body." }), sendDeps)).status, 200);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/send", "b", { draftId: "d1" }), sendDeps)).status, 400, "incomplete binding");
    const ok = { draftProposalId: "p1", draftId: "d1", revision: "r1", contentHash: "a".repeat(64) };
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/send", "b", ok), sendDeps)).status, 409, "sends off by default");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/send", "b", ok), { ...sendDeps, env: { ...ON_BOTH, XAVIOUR_VNEXT_SENDS_ENABLED: "true" } })).status, 200);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/send", "a", ok), { ...sendDeps, env: { ...ON_B_ONLY, XAVIOUR_VNEXT_SENDS_ENABLED: "true" } })).status, 404, "not on the list: as if absent, even with sends on");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/compose/send", null, ok), sendDeps)).status, 401);
    assert.deepEqual(seen, ["prepare:Hello:false", "send:d1:false", "send:d1:true"]);
  });
  it("serves the approved canvas markup, its five assets only, privately and under a strict CSP", async () => {
    const { deps } = harness(ON_B_ONLY);
    const page = await handleVnextPage(req("GET", "/", "b"), deps, { root: true });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /data-session="\/api\/vnext\/session"/);
    for (const f of ["canvas.css", "app.css", "layout.js", "app.js", "orbit.js"]) assert.match(html, new RegExp(`"/vnext/assets/${f.replace(".", "\\.")}"`));
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'; script-src 'self'/);
    assert.equal(page.headers.get("cache-control"), "private, no-store");
    assert.equal((await handleVnextAsset(req("GET", "/vnext/assets/app.js", "b"), "app.js", deps)).status, 200);
    for (const bad of ["../package.json", "index.html", "server.ts", "app.js.map"]) assert.equal((await handleVnextAsset(req("GET", `/vnext/assets/${bad}`, "b"), bad, deps)).status, 404, bad);
    assert.equal(pageHtml('<html lang="en"><link href="canvas.css">'), '<html lang="en" data-session="/api/vnext/session"><link href="/vnext/assets/canvas.css">');
  });

  it("returns the canonical projection v1 built for the session's own user", async () => {
    const { deps, loads } = harness();
    const c = await canvas(deps, "b");
    assert.equal(c.header.projectionVersion, 1);
    assert.ok(c.situations.length > 0 && c.situations.every((s) => s.title.startsWith("bravo")));
    assert.deepEqual(loads, [`${TENANT}:dev-user-b`]);
  });
});

describe("vNext per-user isolation (two users, one tenant)", () => {
  it("one user never receives another user's Situations or details, even by guessing an id", async () => {
    const { deps } = harness();
    const a = await canvas(deps, "a"), b = await canvas(deps, "b");
    assert.ok(a.situations.every((s) => s.title.startsWith("alpha")));
    assert.ok(b.situations.every((s) => s.title.startsWith("bravo")));
    for (const s of a.situations) {
      const r = await handleVnextApi(req("GET", `/api/vnext/situations/${s.situationId}`, "b"), deps);
      if (r.status === 200) assert.doesNotMatch(await r.text(), /alpha/, `b asked for ${s.situationId} and must only ever see its own data`);
      else assert.equal(r.status, 404);
    }
    const onlyA = a.situations.filter((s) => !b.situations.some((x) => x.situationId === s.situationId));
    assert.ok(onlyA.length > 0, "a has Situation ids b does not");
    for (const s of onlyA) assert.equal((await handleVnextApi(req("GET", `/api/vnext/situations/${s.situationId}`, "b"), deps)).status, 404);
  });

  it("one user's decisions and corrections never change, and are never readable by, another user", async () => {
    const { deps } = harness();
    const bBefore = stable(await canvas(deps, "b"));
    const a = await canvas(deps, "a");
    const read = a.situations.find((s) => s.primaryAction?.action === "mark_read")!;
    const d = await handleVnextApi(req("POST", `/api/vnext/situations/${read.situationId}/decision`, "a", { action: "mark_read", version: read.version }), deps);
    assert.equal(d.status, 200);
    const other = (await canvas(deps, "a")).situations.find((s) => s.correctionOptions.some((o) => o.correction === "xaviour_got_this_wrong"))!;
    const c = await handleVnextApi(req("POST", `/api/vnext/situations/${other.situationId}/correction`, "a", { correction: "xaviour_got_this_wrong", version: other.version }), deps);
    assert.equal(c.status, 200);
    assert.equal(stable(await canvas(deps, "b")), bBefore, "b's canvas is byte-identical after a's decision and correction");
    const onlyA = a.situations.filter((s) => !JSON.parse(bBefore).some((x: Card) => x.situationId === s.situationId));
    for (const s of onlyA) {
      assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${s.situationId}/decision`, "b", { action: "mark_read", version: s.version }), deps)).status, 404);
      assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${s.situationId}/correction`, "b", { correction: "this_is_mine", version: s.version }), deps)).status, 404);
    }
  });

  it("layout and preferences: an opaque per-user key; the server stores no layout and has no endpoint for one", async () => {
    const { deps } = harness();
    const sa = (await (await handleVnextApi(req("GET", "/api/vnext/session", "a"), deps)).json()) as { layoutKey: string };
    const sb = (await (await handleVnextApi(req("GET", "/api/vnext/session", "b"), deps)).json()) as { layoutKey: string };
    assert.notEqual(sa.layoutKey, sb.layoutKey);
    assert.equal(sb.layoutKey, layoutKeyOf(B));
    assert.doesNotMatch(sa.layoutKey + sb.layoutKey, /dev-user|dev-tenant/, "the key names no user or tenant");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/layout", "a", { order: ["x"] }), deps)).status, 404);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/session", "a", { layoutKey: sb.layoutKey }), deps)).status, 405);
    assert.equal((await handleVnextApi(req("PUT", "/api/vnext/situations", "a"), deps)).status, 405);
  });

  it("identity is never taken from the browser: query, body and headers naming another user are ignored or refused", async () => {
    const { deps, loads } = harness();
    const viaQuery = await handleVnextApi(req("GET", `/api/vnext/situations?userId=dev-user-a&tenantId=${TENANT}&user=a`, "b", undefined, { "x-user-id": "dev-user-a", "x-tenant-id": TENANT }), deps);
    assert.ok(((await viaQuery.json()) as { situations: Card[] }).situations.every((s) => s.title.startsWith("bravo")));
    const card = (await canvas(deps, "b")).situations[0]!;
    const viaBody = await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/decision`, "b", { action: "mark_read", version: card.version, userId: "dev-user-a", tenantId: TENANT }), deps);
    assert.equal(viaBody.status, 400);
    assert.deepEqual(((await viaBody.json()) as { reasons: string[] }).reasons.sort(), ["UNKNOWN_FIELD:tenantId", "UNKNOWN_FIELD:userId"]);
    assert.ok(loads.every((l) => l === `${TENANT}:dev-user-b`), "only b's own data was ever loaded for b's requests");
  });
});

describe("vNext API boundary: only canonical projection fields cross", () => {
  const CARD = ["projectionVersion", "situationId", "version", "section", "attentionLevel", "reasonCode", "title", "reason", "currentState", "party", "relationshipLabel", "nextMoveOwner", "dueAt", "expiresAt", "freshness", "verifiedUntil", "preparedAction", "primaryAction", "secondaryActions", "correctionOptions", "detailAvailable", "liveNow", "sources", "activity", "waiting", "candidateSection", "recommendation",
    // Recovery 2026-11-05: engagement class and honest draft state (vnext/src/clientProjection.ts), and the closed
    // relationship basis (a code only, never an address).
    "engagement", "draft", "relationship"];
  const HEADER = ["projectionVersion", "now", "status", "message", "counts", "attention", "sources", "presences", "liveNow", "sync"];
  const DETAIL = ["situation", "timeline", "evidence", "verifiedState", "open", "people", "calendar", "prepared"];
  const keysOf = (o: object) => Object.keys(o).sort();
  it("list, card, header and detail carry exactly the v1 fields; no id, body or provider key anywhere in them", async () => {
    const { deps } = harness();
    const c = (await (await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps)).json()) as { header: object; situations: object[] };
    assert.deepEqual(keysOf(c), ["header", "situations"]);
    assert.deepEqual(keysOf(c.header), [...HEADER].sort());
    for (const s of c.situations) assert.deepEqual(keysOf(s), [...CARD].sort());
    for (const s of c.situations as { situationId: string }[]) {
      const d = (await (await handleVnextApi(req("GET", `/api/vnext/situations/${s.situationId}`, "a"), deps)).json()) as object;
      assert.deepEqual(keysOf(d), [...DETAIL].sort());
    }
    const all = JSON.stringify(c);
    assert.doesNotMatch(all, /"(body|snippet|prompt|raw|threadId|messageId|objectId|containerId|accountId|providerRef|tokens|participants|dedupeKey|tenantId|userId)"/);
  });
});

describe("vNext request hygiene and action authority", () => {
  it("POST: a foreign or opaque Origin is refused before identity or data; JSON only; size-capped", async () => {
    const { deps, loads } = harness();
    const body = { action: "mark_read", version: 1 };
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", body, { origin: "https://evil.example" }), deps)).status, 403);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", body, { origin: "null" }), deps)).status, 403);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", "action=mark_read", { "content-type": "application/x-www-form-urlencoded" }), deps)).status, 415);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", "{not json"), deps)).status, 400);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/situations/sit-1/decision", "b", { action: "mark_read", version: 1, pad: "x".repeat(70_000) }), deps)).status, 413);
    assert.deepEqual(loads, []);
  });

  it("a send on stored data is refused: no card offers a prepared reply (the replay cannot draft), and edit has nothing to edit", async () => {
    const { deps } = harness();
    const card = (await canvas(deps, "b")).situations[0]!;
    const approve = await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/decision`, "b", { action: "approve", version: card.version, proposalId: "p", proposalVersion: 1, contextVersion: 1, contentHash: "h" }), deps);
    assert.equal(approve.status, 409);
    assert.deepEqual(((await approve.json()) as { reasons: string[] }).reasons, ["NOT_OFFERED"]);
    const edit = await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/decision`, "b", { action: "edit", version: card.version, proposalId: "p", proposalVersion: 1, contextVersion: 1, body: "x" }), deps);
    assert.equal(edit.status, 409);
  });

  it("a stale version is refused for decisions and corrections, with the current version", async () => {
    const { deps } = harness();
    const card = (await canvas(deps, "b")).situations.find((s) => s.primaryAction?.action === "mark_read")!;
    const d = await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/decision`, "b", { action: "mark_read", version: card.version - 1 }), deps);
    assert.equal(d.status, 409);
    assert.deepEqual(((await d.json()) as { reasons: string[]; currentVersion: number }).reasons, ["STALE_VERSION"]);
    const c = await handleVnextApi(req("POST", `/api/vnext/situations/${card.situationId}/correction`, "b", { correction: "xaviour_got_this_wrong", version: card.version + 5 }), deps);
    assert.equal(c.status, 409);
  });

  it("no Gmail message or thread id and no account id reaches the client; subject lines are masked", async () => {
    const { deps } = harness();
    const list = await (await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps)).text();
    const details = await Promise.all(((JSON.parse(list) as { situations: Card[] }).situations).map(async (s) => (await handleVnextApi(req("GET", `/api/vnext/situations/${s.situationId}`, "a"), deps)).text()));
    const all = list + details.join("");
    assert.doesNotMatch(all, /gmalpha\d0f3a|thalpha\d9b2c|acc-alpha/, "no Gmail message or thread id, no account id");
    assert.ok((JSON.parse(list) as { situations: Card[] }).situations.every((s) => !s.title.includes("@")), "subject lines are masked");
  });
});

describe("vNext early beta (0019): capped self-enrolment behind the allow-list", () => {
  const DEPLOYED = { XAVIOUR_ENV: "production", XAVIOUR_VNEXT_ENABLED: "true" };
  it("cap parsing fails closed: absent, empty, negative, fractional or absurd → 0 (closed); the gate opens only for a sane positive cap", () => {
    for (const v of [undefined, "", " ", "-1", "2.5", "abc", "100000"]) assert.equal(betaCap({ XAVIOUR_VNEXT_BETA_CAP: v }), 0, String(v));
    assert.equal(betaCap({ XAVIOUR_VNEXT_BETA_CAP: "20" }), 20);
    assert.equal(betaOpen({ XAVIOUR_VNEXT_BETA_CAP: "0" }), false);
    assert.equal(vnextFeatureOn({ ...DEPLOYED }), false, "no pair, no cap: off");
    assert.equal(vnextFeatureOn({ ...DEPLOYED, XAVIOUR_VNEXT_BETA_CAP: "20" }), true, "an open beta turns the feature on without a pair");
    assert.equal(vnextFeatureOn({ ...DEPLOYED, XAVIOUR_VNEXT_BETA_CAP: "20", XAVIOUR_VNEXT_ALLOWED_USERS: "a:b,c:d" }), true, "a widened list no longer closes an open beta, but still grants no one access by itself");
    assert.equal(vnextAllowed(A, { ...DEPLOYED, XAVIOUR_VNEXT_BETA_CAP: "20", XAVIOUR_VNEXT_ALLOWED_USERS: "a:b,c:d" }), false);
  });
  it("internal identities never take a seat: an allow-listed pair, or an email on the invite list", async () => {
    const env = { XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-b` };
    assert.equal(await isInternalIdentity(B, "x@example.com", env, async () => false), true, "pair");
    assert.equal(await isInternalIdentity(A, "founder@example.com", env, async (e) => e === "founder@example.com"), true, "invite list");
    assert.equal(await isInternalIdentity(A, "someone@example.com", env, async () => false), false, "a public tester");
    assert.equal(await isInternalIdentity(A, null, env, async () => true), false, "no email: never internal by invite");
  });
  it("an enrolled user has access without being on the list; a not-enrolled user sees the enrol page (200), never the canvas or a 404", async () => {
    const env = { ...DEPLOYED, XAVIOUR_VNEXT_BETA_CAP: "2", XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-b` };
    const { deps, loads } = harness(env, { enrolled: new Set([`${TENANT}:dev-user-a`]) });
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps)).status, 200, "enrolled: the API answers");
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "b"), deps)).status, 200, "allow-listed: unchanged");
    const { deps: d2 } = harness(env, { enrolled: new Set() });
    const page = await handleVnextPage(req("GET", "/", "a"), d2, { root: true });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Join the Xaviour early beta/);
    assert.match(html, /2 of 2 places left/);
    assert.doesNotMatch(html, /canvas\.css/, "the canvas is not served to a non-enrolled user");
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "a"), d2)).status, 404, "the API stays 404 until enrolled");
    assert.equal(loads.filter((l) => l.endsWith("dev-user-a")).length, 1, "only the enrolled user's state was loaded");
  });
  it("enrolment: the form POST enrols and redirects to the canvas; the (cap+1)th user is refused with 'Early beta is currently full'; cross-origin is refused; closed beta → 404", async () => {
    const env = { ...DEPLOYED, XAVIOUR_VNEXT_BETA_CAP: "1" };
    const { deps } = harness(env);
    const form = (who: "a" | "b" | null) => req("POST", "/api/vnext/enroll", who, undefined, { "content-type": "application/x-www-form-urlencoded", origin: APP });
    const anon = await handleVnextEnroll(form(null), deps);
    assert.equal(anon.status, 303); assert.equal(anon.headers.get("location"), "/", "no session: back to the landing");
    const kicked: string[] = [];
    deps.kick = async (u) => { kicked.push(u.userId); };
    const r1 = await handleVnextEnroll(form("a"), deps);
    assert.equal(r1.status, 303); assert.equal(r1.headers.get("location"), "/", "after joining you stay on / and the canvas loads");
    assert.deepEqual(kicked, ["dev-user-a"], "a new enrolment starts the first read at once");
    const forced: boolean[] = [];
    const sync0 = deps.sync; deps.sync = async (u, l, o) => { forced.push(o?.force === true); return sync0(u, l, o); };
    const retry = await handleVnextApi(req("POST", "/api/vnext/sync", "a", {}), deps);
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { sync: { state: string } }).sync.state, "idle");
    assert.deepEqual(forced, [true], "the canvas's Retry asks for a read now");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/sync", "b", {}), deps)).status, 404, "no access, no retry");
    const foreignSync = req("POST", "/api/vnext/sync", "a", undefined, { "content-type": "application/json", origin: "https://evil.example" });
    assert.equal((await handleVnextApi(foreignSync, deps)).status, 403, "cross-origin Retry is refused before any work");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/sync", null, {}), deps)).status, 401, "no session, no retry");
    assert.deepEqual(forced, [true], "the refused calls never reached sync");
    const legacy = await handleVnextPage(req("GET", "/vnext?beta=full", "a"), deps);
    assert.equal(legacy.status, 303); assert.equal(legacy.headers.get("location"), "/?beta=full", "an old /vnext link redirects to / and keeps its query");
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps)).status, 200, "enrolled user now has access");
    const r2 = await handleVnextEnroll(form("b"), deps);
    assert.equal(r2.status, 303); assert.equal(r2.headers.get("location"), "/?beta=full", "seat 2 of cap 1 is refused");
    const full = await (await handleVnextPage(req("GET", "/?beta=full", "b"), deps, { root: true })).text();
    assert.match(full, /Early beta is currently full/);
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "b"), deps)).status, 404, "refused user: no data");
    const json = await handleVnextEnroll(req("POST", "/api/vnext/enroll", "b", {}), deps);
    assert.equal(json.status, 409); assert.equal(((await json.json()) as { error: string }).error, "beta_full");
    const foreign = req("POST", "/api/vnext/enroll", "b", undefined, { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" });
    assert.notEqual((await handleVnextEnroll(foreign, deps)).status, 303, "cross-origin never enrols");
    assert.equal((await handleVnextEnroll(form("a"), harness({ ...DEPLOYED, XAVIOUR_VNEXT_ALLOWED_USERS: `${TENANT}:dev-user-b` }).deps)).status, 404, "beta closed: 404");
    assert.equal((await handleVnextEnroll(form("a"), deps)).status, 303, "already enrolled: idempotent");
  });
  it("the welcome email is a draft only: short, says Now / correct Xaviour / Feedback / nothing sent without confirmation, and no sender exists", async () => {
    assert.equal(WELCOME_EMAIL.subject, "Welcome to Xaviour");
    for (const must of ["early beta", "Now", "wrong", "Feedback", "Nothing is ever sent without your confirmation"]) assert.match(WELCOME_EMAIL.body, new RegExp(must));
    assert.ok(WELCOME_EMAIL.body.split("\n").filter(Boolean).length <= 9, "very short");
    const beta = await import("./beta");
    assert.ok(!Object.keys(beta).some((k) => /send|mail/i.test(k) && k !== "WELCOME_EMAIL"), "no send function in the beta module");
    assert.match(enrollPageHtml({ full: false, notConnected: true, seatsUsed: 0, cap: 20 }), /Connect your mailbox first/);
  });
});

describe("vNext composer recipients (server-side resolution)", () => {
  it("a party reference from a card resolves to the real person through the user's own graph; a typed address passes as typed; an unknown reference is refused; the model never sees an address", async () => {
    const { deps } = harness();
    const seen: ComposeRequest[] = [];
    deps.compose = async (_u, r) => { seen.push(r); return { ok: true, draft: { subject: "Hello", body: "Body." } }; };
    const c = await canvas(deps, "b");
    const person = (c.situations as unknown as { party: { kind: string; ref?: string; display: string } }[]).find((s) => s.party.kind === "person" && s.party.ref)!;
    const ok = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { intent: "ask about Thursday", recipients: [{ ref: person.party.ref }, { address: "new.person@partner.example" }] }), deps);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { recipients: { name: string; address: string | null }[] };
    assert.equal(body.recipients.length, 2);
    assert.equal(body.recipients[0]!.name, person.party.display);
    assert.match(body.recipients[0]!.address ?? "", /@/, "the real address was resolved server-side");
    assert.deepEqual(body.recipients[1], { name: "new.person@partner.example", address: "new.person@partner.example" });
    assert.equal(seen[0]!.to, `${person.party.display}, new.person@partner.example`);
    assert.ok(seen[0]!.to.startsWith(person.party.display), "the known person reaches the model as the card shows them, never as a resolved address");
    const bad = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { intent: "x y z", recipients: [{ ref: "0000000000000000" }] }), deps);
    assert.equal(bad.status, 400);
    const malformed = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { intent: "x y z", recipients: [{ address: "not an address" }] }), deps);
    assert.equal(malformed.status, 400);
    // A reference from user A's canvas means nothing in user B's graph: refused, never resolved to someone else's contact.
    const a = await canvas(deps, "a");
    const other = (a.situations as unknown as { party: { kind: string; ref?: string } }[]).find((s) => s.party.kind === "person" && s.party.ref)!;
    const cross = await handleVnextApi(req("POST", "/api/vnext/compose", "b", { intent: "x y z", recipients: [{ ref: other.party.ref }] }), deps);
    assert.equal(cross.status, 400, "another user's reference is refused");
  });
});

describe("Brief page only: Done on any card and Draft follow-up (16 Nov 2026)", () => {
  it("without the Brief page switch, acknowledge+close and the follow-up route do not exist; with it, Done closes any card", async () => {
    const { deps } = harness(ON_BOTH);
    const c = (await canvas(deps, "b")).situations[0]!;
    const closeReq = () => req("POST", `/api/vnext/situations/${c.situationId}/decision`, "b", { action: "acknowledge", close: true, version: c.version });
    assert.equal((await handleVnextApi(closeReq(), deps)).status, 404);
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/follow-up`, "b", {}), deps)).status, 404);
    const on = harness({ ...ON_BOTH, XAVIOUR_VNEXT_RECONCILE_USER: "dev-tenant-1:dev-user-b", XAVIOUR_VNEXT_BRIEF_PAGE: "on" }).deps;
    const c2 = (await canvas(on, "b")).situations[0]!;
    const done = await handleVnextApi(req("POST", `/api/vnext/situations/${c2.situationId}/decision`, "b", { action: "acknowledge", close: true, version: c2.version }), on);
    assert.equal(done.status, 200);
    const fu = await handleVnextApi(req("POST", `/api/vnext/situations/${c2.situationId}/follow-up`, "b", {}), on);
    assert.equal(fu.status, 409, "a card that waits on nobody has no follow-up");
  });
});

describe("Brief page only: names, reply drafts, archive after unsubscribe (16 Nov 2026, round 3)", () => {
  it("without the Brief page switch the three routes do not exist", async () => {
    const { deps } = harness(ON_BOTH);
    const c = (await canvas(deps, "b")).situations[0]!;
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/names", "b", { situationIds: [c.situationId] }), deps)).status, 404);
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/reply-draft`, "b", { body: "x" }), deps)).status, 404);
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/tidy/archive-sender", "b", { senderDomain: "jobs.ie" }), deps)).status, 404);
  });
  it("with it, names come from the scripted reader and only for the ids asked", async () => {
    const on = { ...harness({ ...ON_BOTH, XAVIOUR_VNEXT_RECONCILE_USER: "dev-tenant-1:dev-user-b", XAVIOUR_VNEXT_BRIEF_PAGE: "on" }).deps, senderNames: async (_u: unknown, _s: unknown, ids: string[]) => Object.fromEntries(ids.map((id) => [id, "Ryanair"])) };
    const c = (await canvas(on, "b")).situations[0]!;
    const r = await handleVnextApi(req("POST", "/api/vnext/names", "b", { situationIds: [c.situationId, "<script>"] }), on);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).names, { [c.situationId]: "Ryanair" }, "malformed ids are dropped before the reader");
  });
});

describe("Brief page only: story, suggested reply, the card's calendar day (release 99)", () => {
  it("without the Brief page switch the story and suggested-reply routes do not exist; a bad date is refused", async () => {
    const { deps } = harness(ON_BOTH);
    const c = (await canvas(deps, "b")).situations[0]!;
    assert.equal((await handleVnextApi(req("GET", `/api/vnext/situations/${c.situationId}/story`, "b"), deps)).status, 404);
    assert.equal((await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/suggested-reply`, "b", {}), deps)).status, 404);
    const on = harness({ ...ON_BOTH, XAVIOUR_VNEXT_RECONCILE_USER: "dev-tenant-1:dev-user-b", XAVIOUR_VNEXT_BRIEF_PAGE: "on" }).deps;
    const story = await handleVnextApi(req("GET", `/api/vnext/situations/${c.situationId}/story`, "b"), on);
    assert.equal(story.status, 200);
    assert.ok(Array.isArray((await story.json()).related));
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/day?date=soon", "b"), on)).status, 400);
  });
  it("release 108: Reply asks for a draft with `asked`, the answer names the address; a card nobody can answer is refused by reason", async () => {
    const seen: boolean[] = [];
    const on = { ...harness({ ...ON_BOTH, XAVIOUR_VNEXT_RECONCILE_USER: "dev-tenant-1:dev-user-b", XAVIOUR_VNEXT_BRIEF_PAGE: "on" }).deps,
      suggestReply: async (_u: unknown, _a: string, objectId: string, asked = false) => { seen.push(asked); return { status: 200, body: { none: true, note: "n", target: objectId } }; } } as VnextDeps;
    let answered = 0;
    // The service-wide ceiling is closed without a readable total (6 Dec 2026) and a test has no database: give it one.
    const { globalBudget, resetGlobalSpend } = await import("./spendCeiling");
    resetGlobalSpend(); await globalBudget(on.env, Date.now(), async () => 0);
    for (const c of (await canvas(on, "b")).situations) {
      const r = await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/suggested-reply`, "b", { asked: true }), on);
      const b = (await r.json()) as { to?: string; target?: string; reasons?: string[] };
      if (r.status === 200) { answered++; assert.match(b.to ?? "", /@/, "the address the reply goes to"); assert.ok(b.target); }
      else { assert.equal(r.status, 409); assert.ok(["NO_REPLY_ADDRESS", "NO_REPLY_TARGET"].includes(b.reasons?.[0] ?? ""), b.reasons?.[0]); }
    }
    assert.ok(answered > 0, "the fixture has someone to answer");
    assert.ok(seen.length === answered && seen.every(Boolean), "asked reaches the drafter");
    // Without a readable total the ceiling is closed: no draft is asked for, and the page gets the calm "none" answer.
    resetGlobalSpend(); seen.length = 0;
    const wasErr = console.error; console.error = () => {};
    // Make the total unreadable here, whatever database the machine has: a fully migrated local database CAN be read,
    // and this check used to pass only where the spend migration had never been applied.
    await globalBudget(on.env, Date.now(), async () => { throw new Error("unreadable in this test"); });
    try {
      for (const c of (await canvas(on, "b")).situations) {
        const r = await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/suggested-reply`, "b", { asked: true }), on);
        if (r.status === 200) assert.equal(((await r.json()) as { none?: boolean }).none, true);
      }
    } finally { console.error = wasErr; resetGlobalSpend(); }
    assert.equal(seen.length, 0, "the drafter is not reached while the total cannot be read");
    // A dead Google grant inside the drafter is a 409 "Reconnect", not a calm "no draft" (it used to be swallowed).
    await globalBudget(on.env, Date.now(), async () => 0);
    class ReconnectCopy extends Error { constructor() { super("x"); this.name = "ReconnectRequiredError"; } }
    const dead = { ...on, suggestReply: async () => { throw new ReconnectCopy(); } } as VnextDeps;
    const tried = await Promise.all((await canvas(on, "b")).situations.map((c) => handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/suggested-reply`, "b", { asked: true }), dead)));
    const said = await Promise.all(tried.map(async (r) => ({ status: r.status, body: (await r.json()) as { reconnectRequired?: boolean; reasons?: string[] } })));
    assert.ok(said.some((r) => r.body.reconnectRequired === true), "a card someone can answer says reconnect");
    assert.ok(said.every((r) => r.status === 409 && (r.body.reconnectRequired === true || Array.isArray(r.body.reasons))), "nothing answers 200 'no draft' or 500");
    resetGlobalSpend();
  });
  it("release 112: the consent route exists for Brief users only; the pilot cannot withdraw; a bad shape is refused", async () => {
    const plain = harness(ON_BOTH).deps;
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/consent", "b"), plain)).status, 404, "no Brief, no route");
    const pilot = harness({ ...ON_BOTH, XAVIOUR_VNEXT_RECONCILE_USER: "dev-tenant-1:dev-user-b", XAVIOUR_VNEXT_BRIEF_PAGE: "on" }).deps;
    const got = await handleVnextApi(req("GET", "/api/vnext/consent", "b"), pilot);
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), { needed: false, accepted: true, version: "2026-11-19" }, "the pilot account reads as part of the pilot");
    assert.equal((await handleVnextApi(req("POST", "/api/vnext/consent", "b", { accept: "yes" }), pilot)).status, 400);
    const no = await handleVnextApi(req("POST", "/api/vnext/consent", "b", { accept: false }), pilot);
    assert.equal(no.status, 409);
    assert.deepEqual((await no.json()).reasons, ["PILOT_ACCOUNT"]);
    assert.equal((await handleVnextApi(req("PUT", "/api/vnext/consent", "b", { accept: true }), pilot)).status, 405);
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/consent", null), pilot)).status, 401, "signed out");
    const list = (await canvas(pilot, "b")) as { header: { consent?: boolean; consentFixed?: boolean } };
    assert.deepEqual([list.header.consent, list.header.consentFixed], [true, true]);
  });
  it("release 110: 'remember' on a correction is accepted (the engine never sees it); any other unknown field is still refused", async () => {
    const { deps } = harness(ON_BOTH);
    const cards = (await canvas(deps, "b")).situations as (Card & { correctionOptions?: { correction: string }[]; version: number })[];
    // Any correction the card offers will do: the point is the extra field, which the engine's parser refuses by name.
    const c = cards.find((x) => (x.correctionOptions ?? []).some((o) => o.correction !== "xaviour_got_this_wrong"));
    assert.ok(c, "the fixture has a card that offers a correction");
    const correction = c.correctionOptions!.find((o) => o.correction !== "xaviour_got_this_wrong")!.correction;
    const bad = await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/correction`, "b", { correction, version: c.version, teach: true }), deps);
    assert.equal(bad.status, 400, "an unknown field is refused as before");
    const ok = await handleVnextApi(req("POST", `/api/vnext/situations/${c.situationId}/correction`, "b", { correction, version: c.version, remember: true }), deps);
    assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()));
  });
});

describe("Google connection that needs its owner (28 Nov 2026)", () => {
  it("any route answers 409 reconnectRequired instead of 500; other faults stay 500", async () => {
    const { ReconnectRequiredError } = await import("../vault");
    const { deps } = harness();
    deps.load = async () => { throw new ReconnectRequiredError("acc-alpha"); };
    for (const url of ["/api/vnext/situations", "/api/vnext/situations/sit-1/source/latest", "/api/vnext/day"]) {
      const r = await handleVnextApi(req("GET", url, "a"), deps);
      assert.equal(r.status, 409, url);
      assert.deepEqual(await r.json(), { error: "Not connected", reconnectRequired: true });
    }
    deps.load = async () => { throw new Error("database down"); };
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/situations", "a"), deps)).status, 500);
  });

  // 6 Dec 2026: in the built app the error comes from ANOTHER bundle's copy of the class, so `instanceof` is false
  // and rev 128 still answered 500. The routes now go by the error's name; these are the cases that got through.
  it("an error from another bundle's copy of the class, and a token Google refuses, also answer 409; a quota 403 does not", async () => {
    const { GmailApiError } = await import("../google/gmail");
    const { deps } = harness();
    class ReconnectCopy extends Error { constructor() { super("Google connection needs to be re-authorized."); this.name = "ReconnectRequiredError"; } }
    class CapabilityCopy extends Error { constructor() { super("not granted"); this.name = "MissingCapabilityError"; } }
    const reconnects = [new ReconnectCopy(), new CapabilityCopy(), new GmailApiError("GET", "/messages/x", 401, "authError", "UNAUTHENTICATED"), new GmailApiError("GET", "/messages/x", 403, "insufficientPermissions", "PERMISSION_DENIED")];
    for (const err of reconnects) for (const url of ["/api/vnext/situations/sit-1/source/latest", "/api/vnext/day"]) {
      deps.load = async () => { throw err; };
      const r = await handleVnextApi(req("GET", url, "a"), deps);
      assert.equal(r.status, 409, `${err.name} ${url}`);
      assert.deepEqual(await r.json(), { error: "Not connected", reconnectRequired: true });
    }
    deps.load = async () => { throw new GmailApiError("GET", "/messages/x", 403, "rateLimitExceeded", "RESOURCE_EXHAUSTED"); };
    assert.equal((await handleVnextApi(req("GET", "/api/vnext/day", "a"), deps)).status, 500, "a quota 403 is not the owner's to cure");
  });
});
