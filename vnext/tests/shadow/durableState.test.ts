/**
 * Durable vNext state (src/state/durable.ts, the proposed 0017 schema's shape): a rebuild from it must be what the live
 * system was, and survive what broke the shadow store. One test per required fix:
 *   1 header verdicts survive replay        2 confirmed self identities survive restart
 *   3 two accounts never collide            4 retention cannot break reconstruction
 *   5 decisions and corrections are durable, re-applied where the user acted, never forced
 * plus the round trip from a real shadow run, Live Now resolutions, and an unknown send that must stay on hold.
 * In memory; the Postgres round trip of the same shapes is vnext/tools/db-dryrun-0017.mjs plus stateStorePg.test.ts.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { buildDemo, DEMO, DEMO_NOW, DEMO_SESSION } from "../../src/api/demo.ts";
import { buildStoredSystem, handleStored } from "../../src/api/storedSystem.ts";
import { handle } from "../../src/api/handler.ts";
import { classifyAutomated } from "../../src/consequence.ts";
import type { ProjectionHeader, SituationProjection } from "../../src/clientProjection.ts";
import { cardDigest, journalEntryFor, rebuild, snapshotState, type DurableAction, type DurableEvent, type UserState } from "../../src/state/durable.ts";
import type { Session } from "../../src/types.ts";
import type { Sys } from "../../src/system.ts";
import { SELF } from "../gmailFixtures.ts";
import { at, SESSION, storedRun, T0 } from "./runFixture.ts";

type List = { header: ProjectionHeader; situations: SituationProjection[] };
const list = (sys: Sys, session: Session = SESSION) => handle(sys, session, "GET", "/api/vnext/situations", null).body as List;
const shape = (s: SituationProjection) => `${s.title}|${s.section}|${s.attentionLevel}|${s.reasonCode}|${s.nextMoveOwner}`;
const NOW = new Date(at(5)).toISOString();
const CURRENT = { historyId: "1", backfillPageToken: null, backfillComplete: true, verifiedAt: T0, verifiedUntil: new Date(at(20)).toISOString(), lastError: null, reauthRequired: false };

/** The shadow run, rebuilt the way the web binding does, then snapshotted into durable form. */
async function fromShadowRun() {
  const live = buildStoredSystem({ session: SESSION, accountId: "acc-syn", accountEmail: SELF, now: NOW, data: await storedRun() });
  const { state, ids } = snapshotState(live, [{ accountId: "acc-syn", email: SELF }]);
  return { live, state, ids };
}
const byTitle = (l: List, t: string) => l.situations.find((s) => s.title.includes(t));

let n = 0;
const mk = (o: { author: string; title: string; category: string; account?: string; container?: string }): DurableEvent => {
  n++;
  const account = o.account ?? "acc-syn";
  return { id: randomUUID(), seq: n, accountId: account, category: o.category, deletedAt: null,
    event: { tenantId: SESSION.tenantId, userId: SESSION.userId, source: "gmail", type: "message.received", providerRef: { connector: "gmail", accountId: account, objectId: `o${n}`, containerId: o.container ?? `c${n}`, revision: "1" },
      occurredAt: new Date(at(-60 + n)).toISOString(), meta: { author: o.author, participants: [SELF], title: o.title, tokens: [], links: [], attachmentNames: [] } } };
};
const bare = (events: DurableEvent[], extra: Partial<UserState> = {}): UserState => ({
  session: SESSION, accounts: [{ accountId: "acc-syn", email: SELF }], selfIdentities: [], events, readings: [], evidence: [], actions: [], live: [],
  sources: [{ accountId: "acc-syn", source: "gmail", cursor: CURRENT }], sends: [], ...extra,
});

test("3D round trip: a real shadow run, snapshotted to durable form and rebuilt, projects the same canvas", async () => {
  const { live, state } = await fromShadowRun();
  const again = rebuild(state, { now: NOW });
  assert.deepEqual(list(again.sys).situations.map(shape).sort(), list(live).situations.map(shape).sort());
  assert.equal(again.report.ingested, state.events.length);
  assert.deepEqual(again.report.skipped, []);
});

test("3D both builds keep the account's owner on the NoExecutor: Guardian's binding never reads ACCOUNT_MISMATCH for the user's own account", async () => {
  const { live, state } = await fromShadowRun();
  const again = rebuild(state, { now: NOW });
  for (const sys of [live, again.sys]) {
    assert.deepEqual(sys.executor.accounts.get("acc-syn"), SESSION);
    assert.throws(() => sys.executor.execute({} as never), /no Executor/);
  }
});

test("3D a rebuilt system knows who is in a stored conversation: the sender of a thread is a participant (a reply to them is not RECIPIENT_NOT_PARTICIPANT)", async () => {
  const { state } = await fromShadowRun();
  const { sys } = rebuild(state, { now: NOW });
  const e = sys.log.events.find((x) => x.source !== "user" && x.meta.author.toLowerCase() !== SELF.toLowerCase())!;
  const who = sys.provider.threadParticipants(e.providerRef.accountId, e.providerRef.containerId).map((p) => p.toLowerCase());
  assert.ok(who.includes(e.meta.author.toLowerCase()), `${e.meta.author} missing from ${who.join(", ")}`);
  assert.ok(who.includes(SELF.toLowerCase()));
  // …and the thread still exists for the authoritative check (not DESTINATION_GONE), with its stored revisions.
  assert.ok(sys.provider.containerObjectIds(e.providerRef.accountId, e.providerRef.containerId).includes(e.providerRef.objectId));
  assert.equal(sys.provider.revisionOf(e.providerRef.objectId), e.providerRef.revision);
});

test("3D fix 1: a header verdict survives replay; an empty reading is never a 'low value' verdict", () => {
  const TITLE = "Information about your workspace";
  assert.equal(classifyAutomated(TITLE).cls, "AUTOMATED_UNCERTAIN");
  const [c, l, none] = [1, 2, 3].map((i) => mk({ author: `no-reply@vendor${i}.example`, title: TITLE, category: "notification" }));
  const r = rebuild(bare([c!, l!, none!], {
    readings: [
      { eventId: c!.id, revision: "1", outcome: "ok", verdict: "consequential", reader: "consequence.adjudicate@1", items: [] },
      { eventId: l!.id, revision: "1", outcome: "ok", verdict: "low_value", reader: "consequence.adjudicate@1", items: [] },
      { eventId: none!.id, revision: "1", outcome: "ok", verdict: null, reader: "consequence@1", items: [] },
    ],
  }), { now: NOW });
  const levels = list(r.sys).situations.map((s) => `${s.party.display}:${s.attentionLevel}`).sort();
  assert.deepEqual(levels, ["vendor1.example:MUST_KNOW", "vendor2.example:QUIET", "vendor3.example:NOT_FULLY_UNDERSTOOD"]);
});

test("3D fix 2: a confirmed second address of the user survives restart", () => {
  const e = mk({ author: "sam.home@personal.example", title: "Note to self about the renewal", category: "human" });
  const without = byTitle(list(rebuild(bare([e]), { now: NOW }).sys), "Note to self")!;
  const withIt = byTitle(list(rebuild(bare([e], { selfIdentities: ["sam.home@personal.example"] }), { now: NOW }).sys), "Note to self")!;
  assert.equal(without.party.kind, "person", "unknown: just someone");
  assert.equal(withIt.party.kind, "you", "confirmed: the user's own address");
  assert.deepEqual([without.relationshipLabel, withIt.relationshipLabel], ["Not known to Xaviour", "Your address, not proven to be you"]);
});

test("3D fix 3: two accounts of one user in one system, with no id collision and a lease each", async () => {
  const { state } = await fromShadowRun();
  const second = [mk({ author: "ops@partner.example", title: "Second account: contract question", category: "human", account: "acc-two" })];
  second[0]!.seq = 1000;
  const r = rebuild({ ...state, accounts: [...state.accounts, { accountId: "acc-two", email: "sam@second.example" }], events: [...state.events, ...second] }, { now: NOW });
  const l = list(r.sys);
  assert.ok(byTitle(l, "REQ-4471") && byTitle(l, "Second account"), "both accounts' mail is on one canvas");
  assert.equal(r.report.ingested, state.events.length + 1);
  assert.equal(new Set(r.ids.toMemory.values()).size, r.ids.toMemory.size, "every durable event has its own in-memory id");
  assert.deepEqual(l.header.sources.map((s) => s.state).sort(), ["current", "not_current"], "the second account was never read: not current");
});

test("3D fix 4: retention may delete old events of closed Situations; the rest rebuilds unchanged, no id drift", async () => {
  const { state } = await fromShadowRun();
  const full = list(rebuild(state, { now: NOW }).sys);
  // The promotion (a closed, quiet Situation) is the third event: removing it shifted every later id in the old store.
  const promo = state.events.find((e) => e.event.meta.title === "Your weekly deals")!;
  const kept = rebuild({ ...state, events: state.events.filter((e) => e !== promo), readings: state.readings.filter((r) => r.eventId !== promo.id) }, { now: NOW });
  const l = list(kept.sys);
  assert.equal(byTitle(l, "Your weekly deals"), undefined);
  assert.equal(shape(byTitle(l, "REQ-4471")!), shape(byTitle(full, "REQ-4471")!), "the open Situation is reconstructed exactly");
});

test("3D fix 5: decisions and corrections are journaled and re-applied on rebuild; never forced, applied where the user acted", async () => {
  const { state } = await fromShadowRun();
  const first = rebuild(state, { now: NOW });
  const until = new Date(at(120)).toISOString();
  const req = byTitle(list(first.sys), "REQ-4471")!, deals = byTitle(list(first.sys), "Your weekly deals")!;
  // The card as the user saw it, taken before acting (what the binding stores with each entry).
  const seen = { req: cardDigest(first.sys, req.situationId), deals: cardDigest(first.sys, deals.situationId) };
  // The user acts through the API; the binding records exactly what was applied.
  assert.equal(handle(first.sys, SESSION, "POST", `/api/vnext/situations/${req.situationId}/decision`, { action: "defer", version: req.version, until }).status, 200);
  assert.equal(handle(first.sys, SESSION, "POST", `/api/vnext/situations/${deals.situationId}/correction`, { correction: "xaviour_got_this_wrong", version: deals.version }).status, 200);
  let seq = 10_000;
  const entry = (sitId: string, kind: "decision" | "correction", body: Record<string, unknown>, version: number, digest: string | null, basedOn = first.maxSeq): DurableAction =>
    ({ id: randomUUID(), seq: ++seq, ...journalEntryFor(first.sys, first.ids, basedOn, sitId, kind, body, version, digest)! });
  const actions = [
    entry(req.situationId, "decision", { action: "defer", until }, req.version, seen.req),
    entry(deals.situationId, "correction", { correction: "xaviour_got_this_wrong" }, deals.version, seen.deals),
  ];
  const after = list(rebuild({ ...state, actions }, { now: NOW }).sys);
  assert.deepEqual([byTitle(after, "REQ-4471")!.section, byTitle(after, "REQ-4471")!.reasonCode], ["Waiting", "DEFERRED"]);
  assert.deepEqual([byTitle(after, "Your weekly deals")!.section, byTitle(after, "Your weekly deals")!.reasonCode], ["Decide", "USER_FLAGGED"]);
  // Where the user acted: before the customer's new question, REQ-4471 was settled and "Later" was not on its card.
  const m3 = state.events.find((e) => e.event.providerRef.objectId === "m3")!;
  // (No card digest here, so it is the position alone that is tested: the offered-action guard runs at that point.)
  const early = { ...actions[0]!, basedOnSeq: m3.seq - 1, params: { until } };
  const r = rebuild({ ...state, actions: [early] }, { now: NOW });
  assert.deepEqual(r.report.skipped.map((x) => x.reasons), [["NOT_OFFERED"]], "re-applied at that point, the guard refuses it again");
  assert.equal(byTitle(list(r.sys), "REQ-4471")!.section, "Today");
  // The card reads differently at replay (a later re-read found another question): the entry is skipped, never forced
  // onto something the user was not shown.
  const m1 = state.events.find((e) => e.event.providerRef.objectId === "m1")!;
  const reread = state.readings.map((r) => (r.eventId !== m1.id ? r : { ...r, items: [...r.items, { kind: "ask" as const, from: "marta@caldera-bank.example", to: SELF, topics: ["pricing"], what: "Can you also send the price list?", dueBasis: "none", derivedBy: "comm.understand@1", confidence: 0.8, presence: "Post" }] }));
  const changed = rebuild({ ...state, readings: reread, actions: [actions[0]!] }, { now: NOW });
  assert.deepEqual(changed.report.skipped.map((x) => x.reasons), [["CARD_CHANGED"]]);
  assert.equal(byTitle(list(changed.sys), "REQ-4471")!.section, "Today", "the new question is in front of the user, not deferred");
  // A journal entry whose Situation is gone (its events deleted) is skipped and reported, never applied elsewhere.
  const gone = rebuild({ ...state, actions: [{ ...actions[0]!, situationKey: randomUUID() }] }, { now: NOW });
  assert.deepEqual(gone.report.skipped.map((x) => x.reasons), [["SITUATION_GONE"]]);
});

test("3D Live Now: a resolved item stays resolved after a restart; the card itself is untouched", () => {
  const demo = buildDemo();
  const { state } = snapshotState(demo, [{ accountId: DEMO.gmail, email: DEMO.self }]);
  // Only the registrar notice (a CONFIRMED deadline today) and its evidence: what makes a Live Now item.
  const domain = state.events.find((e) => e.event.meta.title.startsWith("Your domain"))!;
  const only: UserState = { ...state, session: DEMO_SESSION, events: [domain], readings: state.readings.filter((r) => r.eventId === domain.id),
    evidence: state.evidence.filter((c) => c.eventId === domain.id), sources: state.sources.filter((s) => s.accountId === DEMO.gmail) };
  const card = (s: UserState) => list(rebuild(s, { now: DEMO_NOW }).sys, DEMO_SESSION).situations[0]!;
  assert.equal(card(only).liveNow?.kind, "deadline_soon");
  const resolved = card({ ...only, live: [{ situationKey: domain.id, kind: "deadline_soon", expiresAt: card(only).liveNow!.expiresAt, resolvedAt: DEMO_NOW }] });
  assert.equal(resolved.liveNow, null);
  assert.equal(resolved.section, "Today");
});

test("3D an unknown send stays on hold after a restart: the user checks what happened before anything else", async () => {
  const { state } = await fromShadowRun();
  const m1 = state.events.find((e) => e.event.providerRef.objectId === "m1")!;
  const send = { id: randomUUID(), accountId: "acc-syn", situationKey: m1.id, anchorEventId: m1.id, contentHash: "a".repeat(64), status: "unknown" as const, draftProposalId: randomUUID(), sendProposalId: randomUUID(), sentMessageId: null };
  const card = byTitle(list(rebuild({ ...state, sends: [send] }, { now: NOW }).sys), "REQ-4471")!;
  assert.deepEqual([card.section, card.reasonCode], ["Decide", "SEND_OUTCOME"]);
  assert.deepEqual(card.correctionOptions, [], "nothing is decided over an unresolved send");
  for (const status of ["failed", "authorized", "draft_created"] as const) {
    const card = byTitle(list(rebuild({ ...state, sends: [{ ...send, status }] }, { now: NOW }).sys), "REQ-4471")!;
    assert.notEqual(card.reasonCode, "SEND_OUTCOME", `${status}: no send was started, so nothing holds`);
  }
});

test("3D replay keeps time and deletions as the user lived them: a past 'Later' comes back as due; a deleted message never replays", async () => {
  const { state } = await fromShadowRun();
  const first = rebuild(state, { now: NOW });
  const req = byTitle(list(first.sys), "REQ-4471")!;
  const digest = cardDigest(first.sys, req.situationId);
  const until = new Date(at(10)).toISOString();
  const defer: DurableAction = { id: randomUUID(), seq: 10_001, ...journalEntryFor(first.sys, first.ids, first.maxSeq, req.situationId, "decision", { action: "defer", until }, req.version, digest)! };
  // Rebuilt after the date passed: the deferral is honoured and has come due, as the live clock made it.
  const later = rebuild({ ...state, actions: [defer] }, { now: new Date(at(30)).toISOString() });
  assert.deepEqual(later.report.skipped, []);
  assert.equal(later.report.applied, 1);
  // Exactly what the live system shows for the same decision once its date has passed (the open question is the
  // stronger reason, so a due deferral of a question reads as the question).
  const live = rebuild(state, { now: NOW });
  const liveReq = byTitle(list(live.sys), "REQ-4471")!;
  assert.equal(handleStored(live.sys, SESSION, "POST", `/api/vnext/situations/${liveReq.situationId}/decision`, { action: "defer", version: liveReq.version, until }, at(5)).status, 200);
  const liveBack = byTitle(handleStored(live.sys, SESSION, "GET", "/api/vnext/situations", null, at(30)).body as List, "REQ-4471")!;
  const back = byTitle(list(later.sys), "REQ-4471")!;
  assert.equal(shape(back), shape(liveBack));
  assert.equal(back.section, "Today");
  // A message deleted at the provider never replays: its Situation is gone and nothing else moves.
  const promo = state.events.find((e) => e.event.meta.title === "Your weekly deals")!;
  const gone = rebuild({ ...state, events: state.events.map((e) => (e === promo ? { ...e, deletedAt: NOW } : e)) }, { now: NOW });
  assert.equal(byTitle(list(gone.sys), "Your weekly deals"), undefined);
  assert.equal(gone.report.forgotten, 1);
  assert.equal(shape(byTitle(list(gone.sys), "REQ-4471")!), shape(byTitle(list(first.sys), "REQ-4471")!));
});

test("3D an executed send restores as confirmed by the provider: no 'could not be confirmed' hold after a restart", async () => {
  const { state } = await fromShadowRun();
  const m1 = state.events.find((e) => e.event.providerRef.objectId === "m1")!;
  const sent = { id: randomUUID(), accountId: "acc-syn", situationKey: m1.id, anchorEventId: m1.id, contentHash: "f".repeat(64), status: "executed" as const, draftProposalId: randomUUID(), sendProposalId: randomUUID(), sentMessageId: "sent-x" };
  const card = byTitle(list(rebuild({ ...state, sends: [sent] }, { now: NOW }).sys), "REQ-4471")!;
  assert.notEqual(card.reasonCode, "SEND_OUTCOME");
});
