/**
 * V4 reads (server/vnext/v4Data.ts) and their routes: the original message on demand is scoped to the Situation it was
 * opened from and to the user's own account, never stored; the history reads only the journal; both sit behind the
 * existing session + gate. Run: node --import ./scripts/register-ts.mjs --test server/vnext/v4Data.test.ts
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { buildStoredSystem, type StoredData } from "../../../../vnext/src/api/storedSystem.ts";
import type { StoredEvent } from "../../../../vnext/src/shadow/store.ts";
import { injectKekForTests } from "../crypto";
import { DEV_SESSION_COOKIE, getSessionProvider, mintDevSessionCookie, resolveUser, type AuthenticatedUser } from "../identity";
import { ReconnectRequiredError } from "../vault";
import type { UserSystem } from "./data";
import { handleVnextApi, type VnextDeps } from "./http";
import { originalMessage, readHistory } from "./v4Data";

const T = "dev-tenant-1";
const B: AuthenticatedUser = { tenantId: T, userId: "dev-user-b", sessionId: "s-b" };
const NOW = "2026-10-05T09:05:00.000Z";
const ev = (n: number, from: string, title: string, thread: string): StoredEvent => ({
  id: `evt-${n}`, dedupeKey: `k-${n}`, category: "human", deletedAt: null,
  event: { tenantId: T, userId: "", source: "gmail", type: "message.received", occurredAt: `2026-10-04T09:0${n}:00.000Z`,
    providerRef: { connector: "gmail", accountId: "acc-b", objectId: `gm${n}`, containerId: thread, revision: "1" },
    meta: { author: from, participants: ["b@self.example"], title, tokens: [], links: [], attachmentNames: [] } },
});
function loaded(): UserSystem {
  const data: StoredData = { events: [ev(1, "ana@one.example", "Contract question 1234567", "th-one"), ev(2, "ben@two.example", "Invoice reminder", "th-two")], items: [], evidence: [],
    cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: "2026-10-05T09:00:00.000Z", verifiedUntil: "2026-10-05T09:20:00.000Z", lastError: null, readyAt: null, lastPolledAt: null } } as unknown as StoredData;
  const session = { tenantId: T, userId: B.userId };
  return { session, sys: buildStoredSystem({ session, accountId: "acc-b", accountEmail: "b@self.example", now: NOW, data }) };
}
const situationOf = (l: UserSystem, evt: string) => l.sys.correlator.situationOf(evt)!;
const message = { id: "gm1", threadId: "th-one", from: { name: "Ana", email: "ana@one.example" }, to: ["b@self.example"], subject: "Contract question", snippet: "", bodyText: "Hello,\nCould you confirm the clause?", receivedAt: "2026-10-04T09:01:00.000Z", labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false };

describe("original message on demand", () => {
  it("serves the message behind a handle of THIS Situation, from the event's own account and id", async () => {
    const l = loaded(), sid = situationOf(l, "evt-1");
    const calls: string[] = [];
    const r = await originalMessage(B, l, sid, "ev:evt-1", async (u, acc, id) => { calls.push(`${u.userId}|${acc}|${id}`); return { email: "b@self.example", message }; });
    assert.equal(r.status, 200);
    assert.deepEqual(calls, ["dev-user-b|acc-b|gm1"]);
    const b = r.body as { text: string; gmailUrl: string; truncated: boolean };
    assert.match(b.text, /confirm the clause/); assert.equal(b.truncated, false);
    assert.equal(b.gmailUrl, "https://mail.google.com/mail/u/?authuser=b%40self.example#all/th-one");
  });
  it("says when the message is longer than it shows, and passes Cc on (never silently cut)", async () => {
    const l = loaded(), sid = situationOf(l, "evt-1");
    const long = await originalMessage(B, l, sid, "ev:evt-1", async () => ({ email: "b@self.example", message: { ...message, bodyText: "x".repeat(25_000), cc: ["c@three.example"] } }));
    const b = long.body as { text: string; truncated: boolean; cc: string[] };
    assert.equal(b.text.length, 20_000); assert.equal(b.truncated, true); assert.deepEqual(b.cc, ["c@three.example"]);
    const short = (await originalMessage(B, l, sid, "ev:evt-1", async () => ({ email: "b@self.example", message: { ...message, bodyText: "y".repeat(4_500) } }))).body as { text: string; truncated: boolean; cc: string[] };
    assert.equal(short.text.length, 4_500, "longer than the pipeline's 4,000-character text"); assert.equal(short.truncated, false); assert.deepEqual(short.cc, []);
  });
  it("refuses malformed handles, handles from another Situation and unknown events, without fetching", async () => {
    const l = loaded(), sid = situationOf(l, "evt-1");
    const never = async () => { throw new Error("must not fetch"); };
    assert.equal((await originalMessage(B, l, sid, "evt-1", never)).status, 400);
    assert.equal((await originalMessage(B, l, sid, "ev:../x", never)).status, 400);
    if (situationOf(l, "evt-2") !== sid) assert.equal((await originalMessage(B, l, sid, "ev:evt-2", never)).status, 404, "another Situation's handle");
    assert.equal((await originalMessage(B, l, sid, "ev:evt-99", never)).status, 404);
  });
  it("a message Gmail no longer has is 404; a lost connection is 409 reconnect", async () => {
    const l = loaded(), sid = situationOf(l, "evt-1");
    assert.equal((await originalMessage(B, l, sid, "ev:evt-1", async () => ({ email: "b@self.example", message: undefined }))).status, 404);
    const r = await originalMessage(B, l, sid, "ev:evt-1", async () => { throw new ReconnectRequiredError("x"); });
    assert.equal(r.status, 409); assert.deepEqual(r.body, { error: "Not connected", reconnectRequired: true });
  });
});

describe("history", () => {
  it("is an empty, honest list when the state is not durable", async () => {
    const r = await readHistory(B, loaded(), async () => { throw new Error("must not query"); });
    assert.deepEqual(r.body, { durable: false, history: [] });
  });
  it("maps journal rows to the message they concern, masked like a card title, newest first", async () => {
    const l = loaded();
    l.durable = { ids: { toMemory: new Map([["u1", "evt-1"]]), toDurable: new Map([["evt-1", "u1"]]) } } as unknown as UserSystem["durable"];
    const r = await readHistory(B, l, async () => ({
      actions: [{ kind: "decision", action: "defer", situation_key: "u1", created_at: new Date("2026-10-04T10:00:00Z") }, { kind: "correction", action: "not_mine", situation_key: "gone", created_at: new Date("2026-10-03T10:00:00Z") }],
      sends: [{ status: "executed", reason: null, anchor_event_id: "u1", situation_key: "u1", updated_at: new Date("2026-10-05T08:00:00Z") }],
      composed: [{ state: "SUCCEEDED", at: new Date("2026-10-05T09:00:00Z"), to: ["ana@one.example"], subject: "Delivery 1234567" }, { state: "UNKNOWN_NEEDS_RECONCILE", at: new Date("2026-10-02T09:00:00Z"), to: ["ben@two.example"], subject: "Hello" }],
    }));
    const h = (r.body as { history: { kind: string; action: string; title: string; status?: string; situationId: string | null }[] }).history;
    assert.deepEqual(h.map((x) => `${x.kind}:${x.action}`), ["compose:new_email", "send:reply", "decision:defer", "correction:not_mine", "compose:new_email"]);
    assert.equal(h[0]!.status, "executed"); assert.equal(h[0]!.title, "Delivery •••••", "composed subject masked like titles");
    assert.equal(h[1]!.status, "executed");
    assert.equal(h[2]!.title, "Contract question •••••");
    assert.equal(h[3]!.situationId, null);
    assert.equal(h[4]!.status, "unknown", "an unreconciled engine send is never shown as sent");
  });
});

describe("routes", () => {
  let cookie = "";
  before(async () => { injectKekForTests(randomBytes(32)); cookie = await mintDevSessionCookie("b"); });
  const env = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-b` };
  const deps = (over: Partial<VnextDeps> = {}): VnextDeps => ({ env, apiUser: resolveUser, pageUser: (r: Request) => getSessionProvider().fromCookieHeader(r.headers.get("cookie")), load: async () => loaded(), now: () => Date.parse(NOW), ...over } as unknown as VnextDeps);
  const get = (url: string, signed = true) => new Request("http://localhost:3000" + url, { headers: signed ? { cookie: `${DEV_SESSION_COOKIE}=${cookie}` } : {} });
  it("routes source and history through the session and gate, with private no-store responses", async () => {
    const seen: string[] = [];
    const d = deps({ source: async (_u, _l, id, h) => { seen.push(`${id}|${h}`); return { status: 200, body: { ok: 1 } }; }, history: async () => ({ status: 200, body: { durable: true, history: [] } }) });
    const r = await handleVnextApi(get("/api/vnext/situations/sit-3/source/ev%3Aevt-7"), d);
    assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "private, no-store"); assert.deepEqual(seen, ["sit-3|ev:evt-7"]);
    assert.equal((await handleVnextApi(get("/api/vnext/history"), d)).status, 200);
    assert.equal((await handleVnextApi(get("/api/vnext/history", false), d)).status, 401);
    assert.equal((await handleVnextApi(get("/api/vnext/situations/sit-3/source/ev%3Aevt-7"), deps({ env: { ...env, XAVIOUR_VNEXT_ALLOWED_USERS: `${T}:dev-user-a` } }))).status, 404);
    assert.equal((await handleVnextApi(get("/api/vnext/situations/sit-3/source/ev%3A..%2Fevt-7"), d)).status, 404, "malformed handle never reaches the reader");
  });
});
