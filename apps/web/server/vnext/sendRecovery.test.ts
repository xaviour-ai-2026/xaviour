/**
 * Unknown-send recovery (vnext/src/sendRecovery.ts + api/recoveryPort.ts + server/vnext/sendRecovery.ts): the user's
 * "I checked Sent" answers over the demo's prepared reply, driven into an unknown outcome through the recording engine.
 * Proves: the answers are offered only on hold; WAS_SENT marks the attempt executed in the durable record, the engine's
 * execution and memory, and that attempt can never be sent again; WAS_NOT_SENT settles the old attempt, the old
 * proposal and its confirmation are never reused, and a fresh approval creates a NEW record and NEW proposals; two
 * concurrent answers settle once; a live claim or an in-flight execution refuses the answer; the engine's SUCCEEDED
 * record outranks a "not sent" answer; smuggled fields, stale versions and cards not on hold never reach the stores;
 * a restart restores the hold and the answer works on the restored record.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { buildDemo, DEMO_NOW, DEMO_SESSION } from "../../../../vnext/src/api/demo.ts";
import { handleStoredAsync } from "../../../../vnext/src/api/storedSystem.ts";
import type { SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import { rebuild, snapshotState, type DurableSend } from "../../../../vnext/src/state/durable.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import type { ExecutionRecord } from "../actions/repository";
import type { AuthenticatedUser } from "../identity";
import { engineSendPort, type EngineFns, type JournalSend, type SendJournal } from "./engineSendPort";
import { classifySendEvidence, durableKeyOf, recoveryPort, type RecoveryEngine, type RecoveryStore, type SendEvidence } from "./sendRecovery";

const USER: AuthenticatedUser = { ...DEMO_SESSION, sessionId: "s" };
const NOW = Date.parse(DEMO_NOW);
type Call = { fn: string; id?: string; input?: unknown };

/** The recording engine of actionAuthority.test, reduced: the send's execute returns "needs_reconcile" (unknown). */
/** `evidence`: what Gmail shows, one answer per check (the last repeats); default: the reviewed draft is still there. */
function fakeEngine(executions: Record<string, Partial<ExecutionRecord>[]> = {}, evidence: SendEvidence[] = ["not_sent"]) {
  const calls: Call[] = [];
  const kinds = new Map<string, string>();
  let n = 0;
  const engine: EngineFns & RecoveryEngine = {
    propose: (async (_u, accountId, input) => { const id = `prop-${++n}`; kinds.set(id, (input.action as { type: string }).type); calls.push({ fn: "propose", id, input: { accountId, ...input } }); return { ok: true, proposal: { id }, outcome: "CONFIRMATION_REQUIRED", confirmationRequired: true }; }) as EngineFns["propose"],
    confirm: (async (_u, id) => { calls.push({ fn: "confirm", id }); return { ok: true, confirmationId: "conf-1" }; }) as EngineFns["confirm"],
    execute: (async (_u, id) => {
      calls.push({ fn: "execute", id });
      if (kinds.get(id) === "CREATE_DRAFT") return { ok: true, status: "executed", execution: { id: "exe-d", state: "SUCCEEDED", googleResourceRef: { draftId: "draft-1", messageId: "rev-1" } }, executedIds: [], skipped: [] };
      return { ok: false, status: "needs_reconcile", reason: "unknown" };
    }) as EngineFns["execute"],
    listExecutionsForProposal: (async (_u, id) => { calls.push({ fn: "list", id }); return (executions[id] ?? []) as ExecutionRecord[]; }) as EngineFns["listExecutionsForProposal"],
    resolveUnknownExecution: (async (_u, id, input) => { calls.push({ fn: "resolveUnknown", id, input }); return null; }) as RecoveryEngine["resolveUnknownExecution"],
    setProposalStatus: (async (_u, id, status) => { calls.push({ fn: "setProposalStatus", id, input: status }); }) as RecoveryEngine["setProposalStatus"],
    gmailSendEvidence: async (_u, send, after) => { calls.push({ fn: "gmailEvidence", id: send.sendProposalId, input: after }); return evidence.length > 1 ? evidence.shift()! : evidence[0]!; },
  };
  return { engine, calls, only: (fn: string) => calls.filter((c) => c.fn === fn) };
}

/** The write-ahead journal and the recovery store over ONE row map, with the store's atomic rules. */
function memStore(anchorDurable: string) {
  const rows = new Map<string, DurableSend & { reason?: string }>();
  let seq = 0;
  const journal: SendJournal = {
    begin: async (plan) => {
      const open = [...rows.values()].find((r) => r.anchorEventId === anchorDurable && r.contentHash === plan.contentHash && ["authorized", "draft_created", "sending", "unknown"].includes(r.status));
      if (open) return { id: open.id, status: open.status as JournalSend["status"], draftProposalId: open.draftProposalId, sendProposalId: open.sendProposalId };
      const r: DurableSend = { id: `j-${++seq}`, accountId: "acc-gmail", situationKey: anchorDurable, anchorEventId: anchorDurable, contentHash: plan.contentHash, status: "authorized", draftProposalId: null, sendProposalId: null, sentMessageId: null, claimUntil: null };
      rows.set(r.id, r);
      return { id: r.id, status: r.status, draftProposalId: null, sendProposalId: null };
    },
    claim: async () => true,
    update: async (id, change) => {
      const r = rows.get(id)!;
      const final = r.status === "executed" || r.status === "failed";
      rows.set(id, { ...r, ...(change.reason ? { reason: change.reason } : {}), status: change.status && !final ? change.status : r.status, draftProposalId: r.draftProposalId ?? change.draftProposalId ?? null, sendProposalId: r.sendProposalId ?? change.sendProposalId ?? null, sentMessageId: r.sentMessageId ?? change.sentMessageId ?? null });
      return true;
    },
  };
  const store: RecoveryStore = {
    loadSends: async () => [...rows.values()].map((r) => ({ ...r })),
    resolveSendByUser: async (id, answer) => {
      const r = rows.get(id);
      if (!r || (r.status !== "unknown" && r.status !== "sending") || (r.claimUntil && Date.parse(r.claimUntil) > NOW)) return null;
      const next = { ...r, status: answer === "WAS_NOT_SENT" ? "failed" as const : "executed" as const, reason: { WAS_SENT: "USER_CHECKED_SENT", WAS_NOT_SENT: "USER_CHECKED_NOT_SENT", GMAIL_VERIFIED_SENT: "GMAIL_VERIFIED_SENT" }[answer] };
      rows.set(id, next);
      return { ...next };
    },
  };
  return { journal, store, rows };
}

const list = (sys: Sys) => (handleStoredAsync(sys, DEMO_SESSION, "GET", "/api/vnext/situations", null, engineSendPort(USER, null), NOW) as Promise<{ body: unknown }>).then((r) => (r.body as { situations: SituationProjection[] }).situations);
const residency = async (sys: Sys) => (await list(sys)).find((s) => s.title.startsWith("Data residency"))!;
const approveBody = (c: SituationProjection) => ({ action: "approve", version: c.version, proposalId: c.preparedAction!.proposalId, proposalVersion: c.preparedAction!.proposalVersion, contextVersion: c.preparedAction!.contextVersion, contentHash: c.preparedAction!.contentHash });
const offered = (c: SituationProjection) => [c.primaryAction, ...c.secondaryActions].flatMap((a) => (a ? [a.action] : []));
const reasons = (r: { body: unknown }) => (r.body as { reasons?: string[] }).reasons ?? [];
const ANCHOR = "00000000-0000-4000-8000-00000000a0c4";

/** The demo, approved into an unknown outcome: the card is on hold and offers the two answers. */
async function heldDemo(executions: Record<string, Partial<ExecutionRecord>[]> = {}, evidence: SendEvidence[] = ["not_sent"]) {
  const sys = buildDemo();
  const { engine, calls, only } = fakeEngine(executions, evidence);
  const mem = memStore(ANCHOR);
  const c = await residency(sys);
  const r = await handleStoredAsync(sys, DEMO_SESSION, "POST", `/api/vnext/situations/${c.situationId}/decision`, approveBody(c), engineSendPort(USER, mem.journal, engine), NOW);
  assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["EXECUTION_OUTCOME_UNKNOWN"]);
  const ids = { toMemory: new Map<string, string>(), toDurable: new Map<string, string>() };
  const anchorMem = sys.proposals.latest(c.situationId)!.anchorEventId;
  ids.toMemory.set(ANCHOR, anchorMem); ids.toDurable.set(anchorMem, ANCHOR);
  const port = (nowMs = () => NOW) => recoveryPort(USER, mem.store, durableKeyOf(sys, ids), engine, nowMs);
  const answer = (action: string, over: Record<string, unknown> = {}, p = port()) => residency(sys).then((card) => handleStoredAsync(sys, DEMO_SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action, version: card.version, ...over }, engineSendPort(USER, mem.journal, engine), NOW, p));
  return { sys, engine, calls, only, mem, ids, port, answer, id: c.situationId, row: () => [...mem.rows.values()][0]! };
}

describe("unknown-send recovery: offered only on hold", () => {
  it("after an unknown outcome the card is in Decide (SEND_OUTCOME) and offers exactly the two answers; nothing that closes it", async () => {
    const h = await heldDemo();
    const c = await residency(h.sys);
    assert.deepEqual([c.section, c.reasonCode], ["Decide", "SEND_OUTCOME"]);
    assert.ok(offered(c).includes("checked_sent") && offered(c).includes("checked_not_sent"));
    assert.ok(!offered(c).includes("acknowledge") && !offered(c).includes("defer") && !offered(c).includes("review"));
    assert.equal(h.row().status, "unknown");
  });

  it("a card not on hold refuses the answers (NOT_OFFERED), as do a stale version and a smuggled field; the stores are never touched", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const mem = memStore(ANCHOR);
    const c = await residency(sys);
    const port = recoveryPort(USER, mem.store, () => null, engine);
    const post = (body: unknown) => handleStoredAsync(sys, DEMO_SESSION, "POST", `/api/vnext/situations/${c.situationId}/decision`, body, engineSendPort(USER, mem.journal, engine), NOW, port);
    assert.deepEqual([(await post({ action: "checked_sent", version: c.version })).status, reasons(await post({ action: "checked_sent", version: c.version }))], [409, ["NOT_OFFERED"]]);
    assert.deepEqual([(await post({ action: "checked_sent", version: c.version - 1 })).status], [409]);
    const smuggled = await post({ action: "checked_sent", version: c.version, sendId: "j-9", messageId: "x" });
    assert.equal(smuggled.status, 400); assert.ok(reasons(smuggled).includes("UNKNOWN_FIELD:sendId"));
    assert.deepEqual(calls, []); assert.equal(mem.rows.size, 0);
  });
});

describe("unknown-send recovery: WAS_SENT", () => {
  it("marks the attempt executed everywhere and that attempt is never sent again", async () => {
    const h = await heldDemo({ "prop-2": [{ id: "exe-s", state: "UNKNOWN_NEEDS_RECONCILE", createdAt: DEMO_NOW }] });
    const before = h.calls.length;
    const r = await h.answer("checked_sent");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((r.body as { result: { status: string } }).result.status, "confirmed_sent");
    assert.deepEqual([h.row().status, h.row().reason], ["executed", "USER_CHECKED_SENT"]);
    assert.deepEqual(h.only("resolveUnknown").map((c) => [c.id, (c.input as { state: string }).state]), [["exe-s", "SUCCEEDED"]]);
    assert.deepEqual(h.only("setProposalStatus").map((c) => [c.id, c.input]), [["prop-2", "EXECUTED"]]);
    assert.equal(h.calls.slice(before).filter((c) => c.fn === "execute" || c.fn === "propose" || c.fn === "confirm").length, 0, "an answer never sends");
    const c = await residency(h.sys);
    assert.notEqual(c.reasonCode, "SEND_OUTCOME");
    assert.ok(!offered(c).includes("checked_sent") && !offered(c).includes("review"), "no hold, no second approval of the sent reply");
    assert.ok(h.sys.receipts.some((x) => x.verified && /checked/i.test(x.summary)));
    // Approving the same proposal again is refused: it is executed.
    const p = h.sys.proposals.latest(h.id)!;
    const again = await handleStoredAsync(h.sys, DEMO_SESSION, "POST", `/api/vnext/situations/${h.id}/decision`, { action: "approve", version: c.version, proposalId: p.id, proposalVersion: p.version, contextVersion: h.sys.store.get(h.id).contextVersion, contentHash: p.contentHash }, engineSendPort(USER, h.mem.journal, h.engine), NOW);
    assert.notEqual(again.status, 200);
    assert.equal(h.only("execute").length, 2, "the draft and the ONE original send attempt; the send never ran again");
  });

  it("the engine's SUCCEEDED record outranks a 'not sent' answer: kept as sent, the user is told", async () => {
    const h = await heldDemo({ "prop-2": [{ id: "exe-s", state: "SUCCEEDED", createdAt: DEMO_NOW, googleResourceRef: { messageId: "sent-9" } }] });
    const r = await h.answer("checked_not_sent");
    assert.equal(r.status, 200);
    const result = (r.body as { result: { status: string; detail: { refused: string[] } } }).result;
    assert.deepEqual([result.status, result.detail.refused], ["confirmed_sent", ["ENGINE_RECORD_SENT"]]);
    assert.equal(h.row().status, "executed");
  });
});

describe("unknown-send recovery: WAS_NOT_SENT", () => {
  it("settles the old attempt; a fresh approval makes a NEW record and NEW proposals, the old confirmation is never reused", async () => {
    const h = await heldDemo({ "prop-2": [{ id: "exe-s", state: "UNKNOWN_NEEDS_RECONCILE", createdAt: DEMO_NOW }] });
    const oldSend = h.row().sendProposalId;
    const r = await h.answer("checked_not_sent");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([h.row().status, h.row().reason], ["failed", "USER_CHECKED_NOT_SENT"]);
    assert.deepEqual(h.only("resolveUnknown").map((c) => (c.input as { state: string }).state), ["FAILED_RETRYABLE"]);
    assert.deepEqual(h.only("setProposalStatus").map((c) => [c.id, c.input]), [[oldSend, "CLOSED_NOT_SENT"]]);
    const c = await residency(h.sys);
    assert.notEqual(c.reasonCode, "SEND_OUTCOME");
    assert.ok(c.preparedAction, "a fresh reply is prepared (the demo's stub can draft)");
    assert.ok(offered(c).includes("review"));
    // The new approval: a new write-ahead record and a new SEND_EMAIL proposal; the old send proposal is never confirmed again.
    const r2 = await handleStoredAsync(h.sys, DEMO_SESSION, "POST", `/api/vnext/situations/${c.situationId}/decision`, approveBody(c), engineSendPort(USER, h.mem.journal, h.engine), NOW);
    assert.equal(r2.status, 409, "the fake engine answers unknown again");
    assert.equal(h.mem.rows.size, 2, "a NEW write-ahead record");
    const fresh = [...h.mem.rows.values()][1]!;
    assert.notEqual(fresh.sendProposalId, oldSend);
    assert.deepEqual(h.only("confirm").map((x) => x.id), [oldSend, fresh.sendProposalId], "each proposal confirmed once; the old one never again");
  });
});

describe("unknown-send recovery: 'not sent' needs Gmail's positive evidence", () => {
  const UNKNOWN = { "prop-2": [{ id: "exe-s", state: "UNKNOWN_NEEDS_RECONCILE", createdAt: DEMO_NOW }] } as Record<string, Partial<ExecutionRecord>[]>;
  const refusedOf = (r: { body: unknown }) => JSON.stringify(r.body);
  const stillHeld = async (h: Awaited<ReturnType<typeof heldDemo>>) => {
    assert.equal(h.row().status, "unknown");
    assert.deepEqual(h.only("resolveUnknown"), []);
    const c = await residency(h.sys);
    assert.equal(c.reasonCode, "SEND_OUTCOME", "still on hold");
    assert.ok(!offered(c).includes("review"), "no new reply can be approved while unknown");
  };

  it("Gmail shows the sent message (SENT, same thread): kept as sent, the user is told", async () => {
    const h = await heldDemo(UNKNOWN, ["sent"]);
    const r = await h.answer("checked_not_sent");
    const result = (r.body as { result: { status: string; detail: { refused: string[] } } }).result;
    assert.deepEqual([result.status, result.detail.refused], ["confirmed_sent", ["GMAIL_SHOWS_SENT"]]);
    assert.deepEqual([h.row().status, h.row().reason], ["executed", "GMAIL_VERIFIED_SENT"], "recorded as Gmail-verified, not as the user's word");
    assert.deepEqual(h.only("resolveUnknown").map((c) => [(c.input as { state: string; errorClass: string }).state, (c.input as { errorClass: string }).errorClass]), [["SUCCEEDED", "gmail_verified_sent"]]);
  });

  it("draft deleted by hand, no matching sent message: NOT treated as sent, NOT as not-sent; stays unknown, no retry", async () => {
    const h = await heldDemo(UNKNOWN, ["unconfirmed"]);
    const r = await h.answer("checked_not_sent");
    assert.ok(refusedOf(r).includes("GMAIL_UNCONFIRMED"), refusedOf(r));
    await stillHeld(h);
  });

  it("Gmail API failure: refused, stays unknown, no retry", async () => {
    const h = await heldDemo(UNKNOWN, ["unavailable"]);
    const r = await h.answer("checked_not_sent");
    assert.ok(refusedOf(r).includes("GMAIL_UNAVAILABLE"), refusedOf(r));
    await stillHeld(h);
  });

  it("delayed reconciliation: inconclusive first, the sent message appears later and settles it as sent; nothing is ever re-sent", async () => {
    const h = await heldDemo(UNKNOWN, ["unconfirmed", "sent"]);
    const before = h.only("execute").length;
    assert.ok(refusedOf(await h.answer("checked_not_sent")).includes("GMAIL_UNCONFIRMED"));
    await stillHeld(h);
    const later = await h.answer("checked_not_sent");
    assert.equal((later.body as { result: { status: string } }).result.status, "confirmed_sent");
    assert.equal(h.row().status, "executed");
    assert.equal(h.only("execute").length, before, "an answer never sends");
  });

  it("'sent' needs no Gmail check: it can only prevent a send, never cause one", async () => {
    const h = await heldDemo(UNKNOWN, ["unavailable"]);
    assert.equal((await h.answer("checked_sent")).status, 200);
    assert.deepEqual(h.only("gmailEvidence"), []);
  });
});

describe("classifySendEvidence: only positive evidence counts (Gmail keeps the thread, not the message ids)", () => {
  const T0 = Date.parse("2026-10-26T18:00:00Z");
  const expect = { draftMessageId: "m-rev-1", recipients: ["Sam@Example.com"], after: T0 };
  const sent = (at: number, to = ["sam@example.com"], labels = ["SENT"]) => ({ labelIds: labels, internalDate: at, recipients: to });
  it("sent: exactly one SENT message in the thread, after the send started, to exactly the draft's recipients", () => {
    assert.equal(classifySendEvidence(expect, null, [sent(T0 + 2000)]), "sent");
  });
  it("a missing draft alone is not 'sent' (deleted by hand, nothing matching in the thread)", () => {
    assert.equal(classifySendEvidence(expect, null, []), "unconfirmed");
  });
  it("an earlier send to the same person in the same thread does not count", () => {
    assert.equal(classifySendEvidence(expect, null, [sent(T0 - 60_000)]), "unconfirmed");
  });
  it("other recipients, a message still marked DRAFT, or two candidates: not conclusive", () => {
    assert.equal(classifySendEvidence(expect, null, [sent(T0 + 2000, ["someone@else.com"])]), "unconfirmed");
    assert.equal(classifySendEvidence(expect, null, [sent(T0 + 2000, ["sam@example.com"], ["SENT", "DRAFT"])]), "unconfirmed");
    assert.equal(classifySendEvidence(expect, null, [sent(T0 + 2000), sent(T0 + 4000)]), "unconfirmed");
  });
  it("not sent: the exact reviewed revision is still a draft and nothing matching was sent; a different revision proves nothing", () => {
    assert.equal(classifySendEvidence(expect, { messageId: "m-rev-1" }, []), "not_sent");
    assert.equal(classifySendEvidence(expect, { messageId: "m-rev-2" }, []), "unconfirmed");
    assert.equal(classifySendEvidence(expect, { messageId: "m-rev-1" }, [sent(T0 + 2000)]), "sent");
  });
});

describe("unknown-send recovery: concurrency and in-flight protection", () => {
  it("two concurrent answers: exactly one settles the record, the other is refused as already resolved", async () => {
    const h = await heldDemo();
    const card = await residency(h.sys);
    const post = () => handleStoredAsync(h.sys, DEMO_SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "checked_sent", version: card.version }, engineSendPort(USER, h.mem.journal, h.engine), NOW, h.port());
    const [a, b] = await Promise.all([post(), post()]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], JSON.stringify([a.body, b.body]));
    const refused = a.status === 409 ? a : b;
    assert.ok(reasons(refused).includes("ALREADY_RESOLVED") || reasons(refused).includes("STALE_VERSION") || reasons(refused).includes("NOT_OFFERED"));
    assert.equal(h.row().status, "executed");
  });

  it("a record another process still drives (live claim) or an execution started seconds ago is not answerable yet", async () => {
    const held = await heldDemo();
    held.row().claimUntil = new Date(NOW + 60_000).toISOString();
    const r = await held.answer("checked_sent");
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["SEND_IN_PROGRESS"]);
    assert.equal(held.row().status, "unknown");
    const started = await heldDemo({ "prop-2": [{ id: "exe-s", state: "EXTERNAL_STARTED", createdAt: new Date(NOW - 10_000).toISOString() }] });
    const r2 = await started.answer("checked_not_sent");
    assert.equal(r2.status, 409); assert.deepEqual(reasons(r2), ["SEND_IN_PROGRESS"]);
    assert.equal(started.only("resolveUnknown").length, 0);
    // Once that execution is stale (the owner died), the answer is taken and the execution settled.
    const r3 = await started.answer("checked_not_sent", {}, started.port(() => NOW + 400_000));
    assert.equal(r3.status, 200);
    assert.deepEqual(started.only("resolveUnknown").map((c) => (c.input as { state: string }).state), ["FAILED_RETRYABLE"]);
  });
});

describe("unknown-send recovery: restart", () => {
  it("the hold is restored from the durable record alone; the answer settles the restored record; the next rebuild holds nothing", async () => {
    const h = await heldDemo({ "prop-2": [{ id: "exe-s", state: "UNKNOWN_NEEDS_RECONCILE", createdAt: DEMO_NOW }] });
    const { state } = snapshotState(h.sys, [{ accountId: "acc-gmail", email: "sam@syncorp.example" }]);
    const anchorMem = h.sys.proposals.latest(h.id)!.anchorEventId;
    const anchorDurable = state.events.find((e) => h.sys.log.get(anchorMem).providerRef.objectId === e.event.providerRef.objectId)!.id;
    const row = h.row();
    const restoredRow: DurableSend = { ...row, anchorEventId: anchorDurable, situationKey: anchorDurable };
    const rows = new Map([[row.id, restoredRow]]);
    const store: RecoveryStore = { loadSends: async () => [...rows.values()], resolveSendByUser: async (id, a) => { const r = rows.get(id)!; if (r.status !== "unknown") return null; const n = { ...r, status: a === "WAS_SENT" ? "executed" as const : "failed" as const }; rows.set(id, n); return n; } };
    const rebuilt = rebuild({ ...state, sends: [restoredRow] }, { now: DEMO_NOW });
    const card = (await list(rebuilt.sys)).find((s) => s.title.startsWith("Data residency"))!;
    assert.equal(card.reasonCode, "SEND_OUTCOME", "restored on hold");
    assert.ok(offered(card).includes("checked_sent"));
    const port = recoveryPort(USER, store, durableKeyOf(rebuilt.sys, rebuilt.ids), h.engine);
    const r = await handleStoredAsync(rebuilt.sys, DEMO_SESSION, "POST", `/api/vnext/situations/${card.situationId}/decision`, { action: "checked_sent", version: card.version }, engineSendPort(USER, null), NOW, port);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(rows.get(row.id)!.status, "executed");
    const again = rebuild({ ...state, sends: [...rows.values()] }, { now: DEMO_NOW });
    const after = (await list(again.sys)).find((s) => s.title.startsWith("Data residency"))!;
    assert.notEqual(after.reasonCode, "SEND_OUTCOME");
    assert.ok(!offered(after).includes("review"), "an executed send is never offered again after a restart");
  });
});
