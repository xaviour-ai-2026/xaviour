/**
 * The web binding's stored system (src/api/storedSystem.ts): a user's vNext system rebuilt from what the shadow stored,
 * as apps/web's /vnext routes use it. Built from a real shadow run over recorded fixtures (no network, no model, no
 * database: the in-memory store). Proves the rebuild matches the run, the lease is restored and never renewed, no
 * Executor is reachable, decisions keep their version checks, and nothing a client receives carries a provider id or body.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildStoredSystem, handleStored, type StoredData } from "../../src/api/storedSystem.ts";
import { classifyAutomated } from "../../src/consequence.ts";
import { replay, type StoredEvent } from "../../src/shadow/store.ts";
import { seedSelf } from "../../src/shadow/intake.ts";
import { ReadingCacheModel, ReplayProvider } from "../../src/shadow/plumbing.ts";
import { createSystem } from "../../src/system.ts";
import { projectCanvas } from "../../src/clientProjection.ts";
import type { SituationProjection } from "../../src/clientProjection.ts";
import { MARTA, SELF } from "../gmailFixtures.ts";
import { at, SESSION, storedRun, T0 } from "./runFixture.ts";

const build = (data: StoredData, nowMs = at(5)) => buildStoredSystem({ session: SESSION, accountId: "acc-syn", accountEmail: SELF, now: new Date(nowMs).toISOString(), data });
type Canvas = { header: { status: string; sources: { state: string }[]; liveNow: unknown[] }; situations: SituationProjection[] };
const list = (sys: ReturnType<typeof build>, nowMs = at(5)) => handleStored(sys, SESSION, "GET", "/api/vnext/situations", null, nowMs).body as Canvas;
const main = (c: Canvas) => c.situations.find((s) => s.title.includes("REQ-4471"))!;

test("3B-W the stored system is the shadow's own state: same Situation, open again after the new question", async () => {
  const c = list(build(await storedRun()));
  assert.equal(c.header.sources[0]!.state, "current", "inside the window the last real pull recorded");
  assert.equal(main(c).attentionLevel, "NEEDS_YOU");
  assert.equal(main(c).nextMoveOwner, "USER");
  assert.equal(c.situations.find((s) => s.title === "Your weekly deals")!.section, "Tidy");
});

test("3B-W the lease is restored as the last pull recorded it and never renewed: later, the source is not current and Live Now is empty", async () => {
  const data = await storedRun();
  const sys = build(data);
  const recorded = data.cursor.verifiedUntil;
  const c = list(sys, at(24 * 60));
  assert.equal(c.header.sources[0]!.state, "not_current");
  assert.notEqual(c.header.status, "CLEAR");
  assert.deepEqual(c.header.liveNow, []);
  assert.ok(c.situations.every((s) => s.verifiedUntil === null && s.liveNow === null), "no card claims a verification window it does not have");
  assert.equal(sys.leases.get("acc-syn")!.verifiedUntil, recorded, "reading the canvas renewed nothing");
});

test("3B-W a source never read is 'never checked', and one that needs reconnecting says so", async () => {
  const data = await storedRun();
  const never = list(build({ ...data, cursor: { ...data.cursor, verifiedAt: null, verifiedUntil: null } }));
  assert.equal(never.header.sources[0]!.state, "not_current");
  const reauth = list(build({ ...data, cursor: { ...data.cursor, reauthRequired: true, lastError: "reauth_required" } }));
  assert.equal(reauth.header.sources[0]!.state, "reconnect");
});

test("3B-W no Executor: approving is refused on the synchronous path, editing has nothing to edit, and every Executor call throws", async () => {
  const sys = build(await storedRun());
  const card = main(list(sys));
  const approve = handleStored(sys, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "approve", version: card.version, proposalId: "p-1", proposalVersion: 1, contextVersion: 1, contentHash: "x" }, at(5));
  assert.equal(approve.status, 409); assert.deepEqual((approve.body as { reasons: string[] }).reasons, ["SEND_NOT_CONNECTED"], "the synchronous path never sends");
  // Editing only makes a new proposal version (no provider): the handler judges it, and here refuses it.
  const edit = handleStored(sys, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "edit", version: card.version, proposalId: "p-1", proposalVersion: 1, contextVersion: 1, body: "x" }, at(5));
  assert.equal(edit.status, 409);
  assert.throws(() => sys.executor.propose(SESSION, { type: "CREATE_DRAFT", accountId: "acc-syn", containerId: "th1", to: [MARTA], body: "x" }, "user"), /no Executor/);
  assert.throws(() => sys.executor.execute(SESSION, "p-1", "k"), /no Executor/);
  // The replay's model cannot draft: opening a card prepares nothing.
  handleStored(sys, SESSION, "GET", `/api/vnext/situations/${card.situationId}`, null, at(5));
  assert.ok(list(sys).situations.every((s) => s.preparedAction === null));
});

test("3B-W decisions keep the Decision API's guards: a stale version is refused; a deferral comes back when real time passes", async () => {
  const sys = build(await storedRun());
  const card = main(list(sys));
  const until = new Date(at(60)).toISOString();
  const ok = handleStored(sys, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "defer", version: card.version, until }, at(5));
  assert.equal(ok.status, 200);
  assert.equal(main(list(sys)).section, "Waiting");
  const stale = handleStored(sys, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "defer", version: card.version, until }, at(6));
  assert.equal(stale.status, 409); assert.deepEqual((stale.body as { reasons: string[] }).reasons, ["STALE_VERSION"]);
  // Back in front of the user; the open question is the stronger reason, so it names that rather than the deferral.
  const back = main(list(sys, at(61)));
  assert.deepEqual([back.section, back.attentionLevel, back.nextMoveOwner], ["Today", "NEEDS_YOU", "USER"]);
});

test("3B-W nothing a client receives carries a provider id, a Message-ID or a body", async () => {
  const data = await storedRun();
  const sys = build(data);
  const c = list(sys);
  const details = c.situations.map((s) => handleStored(sys, SESSION, "GET", `/api/vnext/situations/${s.situationId}`, null, at(5)).body);
  const out = JSON.stringify({ c, details });
  for (const e of data.events) {
    assert.ok(!out.includes(`"${e.event.providerRef.objectId}"`) && !out.includes(`"${e.event.providerRef.containerId}"`), `provider id of ${e.id} leaked`);
  }
  assert.doesNotMatch(out, /@caldera>|@syncorp>|ZXCANARY|backup location by Friday|acc-syn/);
  // Subject lines are masked. (A person is named by the address the store kept: it holds no display names.)
  assert.ok(c.situations.every((s) => !s.title.includes("@")));
});

test("3B-W fail closed: an uncertain machine subject with an empty stored reading is not understood, never quiet; a stored notice is kept", async () => {
  const TITLE = "Information about your workspace";
  assert.equal(classifyAutomated(TITLE).cls, "AUTOMATED_UNCERTAIN", "precondition: the header rules cannot decide this subject");
  const ev = (n: number, title: string): StoredEvent => ({
    id: `evt-${n}`, dedupeKey: `k-${n}`, category: "notification", deletedAt: null,
    event: { tenantId: SESSION.tenantId, userId: "", source: "gmail", type: "message.received", providerRef: { connector: "gmail", accountId: "acc-syn", objectId: `o${n}`, containerId: `c${n}`, revision: "1" },
      occurredAt: `2026-10-01T0${n}:00:00.000Z`, meta: { author: `no-reply@vendor${n}.example`, participants: [SELF], title, tokens: [], links: [], attachmentNames: [] } },
  });
  const notice = { id: "it-1", tenantId: SESSION.tenantId, eventId: "evt-2", derivedBy: "consequence.adjudicate@1", confidence: 0.7, presence: "Post" as const, kind: "notice" as const, families: ["unclassified"], severity: "medium" as const, resolves: [], basis: "model" as const };
  const data: StoredData = {
    events: [ev(1, TITLE), ev(2, TITLE)],
    items: [{ eventId: "evt-1", revision: "1", outcome: "ok", items: [] }, { eventId: "evt-2", revision: "1", outcome: "ok", items: [notice] }],
    evidence: [], cursor: { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: T0, verifiedUntil: new Date(at(20)).toISOString(), lastError: null, reauthRequired: false },
  };
  const levels = (c: Canvas) => c.situations.map((s) => `${s.title.length ? s.activity.latestAt!.slice(11, 13) : ""}:${s.attentionLevel}`).sort();
  // The web binding: the empty reading proves nothing, so the first stays unjudged (not understood); the notice is kept.
  assert.deepEqual(levels(list(build(data))), ["01:NOT_FULLY_UNDERSTOOD", "02:MUST_KNOW"]);
  // The shadow runner's own restart (default) still reads the empty reading as a low-value verdict: quiet.
  const runner = createSystem({ now: new Date(at(5)).toISOString(), session: SESSION, selfIdentity: SELF, accounts: [{ accountId: "acc-syn", source: "gmail" }] });
  seedSelf(runner, SELF); runner.model = new ReadingCacheModel(); runner.provider = new ReplayProvider(SESSION.tenantId, SESSION.userId, SELF);
  replay(runner, SESSION.userId, data.events, data.items, data.evidence);
  assert.deepEqual(levels(projectCanvas(runner, SESSION) as unknown as Canvas), ["01:QUIET", "02:MUST_KNOW"]);
});

test("3B-W a rebuilt system never reissues a version: with a floor, every card's version is above it and a pre-rebuild version is refused", async () => {
  const data = await storedRun();
  const before = build(data);
  const card = main(list(before));
  const ok = handleStored(before, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "defer", version: card.version, until: new Date(at(60)).toISOString() }, at(5));
  assert.equal(ok.status, 200);
  const held = main(list(before)).version;
  // A rebuild (new pull or restart) with a floor above everything handed out: the held version can no longer match.
  const floor = Math.max(...list(before).situations.map((s) => s.version));
  const after = buildStoredSystem({ session: SESSION, accountId: "acc-syn", accountEmail: SELF, now: new Date(at(6)).toISOString(), data, versionFloor: floor });
  assert.ok(list(after).situations.every((s) => s.version > floor));
  const stale = handleStored(after, SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "defer", version: held, until: new Date(at(60)).toISOString() }, at(6));
  assert.equal(stale.status, 409); assert.deepEqual((stale.body as { reasons: string[] }).reasons, ["STALE_VERSION"]);
});
