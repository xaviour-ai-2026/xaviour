/**
 * Phase 2 tests 11-17, 21 and 28: one decision, exactly-once execution, writeback verification,
 * receipts and feedback, staleness, replies made elsewhere, unknown outcomes, and server-derived
 * human origin. Synthetic data only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decisionApi.ts";
import { derive } from "../src/derive.ts";
import { canvas, situationView } from "../src/projection.ts";
import { ACC, approvePayload, arrive, LATER_INBOUND, OTHER_SESSION, scenario, SESSION, USER_REPLY_ELSEWHERE } from "./fixture.ts";

test("11 one decision: the canvas shows one Situation with one proposal", () => {
  const { sys, sit } = scenario();
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "NEEDS_YOU");
  assert.equal(c.needsYou, 1);
  assert.equal(c.situations.length, 1);
  const view = situationView(sys, SESSION, sit.id)!;
  assert.equal(view.proposal!.status, "presented");
  assert.equal(view.evidence.length, 6);
  assert.ok(view.evidence.every((e) => e.handle.startsWith("ev:") && !("objectId" in e)), "evidence is exposed as opaque handles");
  assert.deepEqual([c.presences.Post, c.presences.Relay, c.presences.Chrono, c.presences.Scribe, c.presences.Circle], ["bright", "bright", "bright", "bright", "bright"]);
});

test("12 approve and execute once: a double submit produces a single send", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  const first = decide(sys, SESSION, payload);
  const second = decide(sys, SESSION, payload);
  assert.deepEqual([first.ok, second.ok], [true, true]);
  assert.equal((first as { status: string }).status, "executed");
  assert.equal((second as { status: string }).status, "already_executed");
  assert.equal(sys.provider.calls.sends, 1);
  assert.equal(sys.provider.calls.drafts, 1);
  assert.equal(sys.decisions.length, 1);
  assert.equal(sys.receipts.length, 1);
  assert.equal(sys.executor.executions.filter((e) => e.state === "SUCCEEDED").length, 2, "one draft creation and one send, each once");
});

test("13 writeback verification: resolved only after read-back; a missing message returns to the user", () => {
  const ok = scenario();
  decide(ok.sys, SESSION, approvePayload(ok.sys, ok.sit.id));
  assert.equal(ok.sys.store.get(ok.sit.id).state, "resolved");
  assert.equal(ok.sys.provider.calls.readbacks, 1);
  assert.equal(ok.sys.proposals.latest(ok.sit.id)!.verified, true);

  const lost = scenario();
  lost.sys.provider.hideSentOnReadback = true;
  const res = decide(lost.sys, SESSION, approvePayload(lost.sys, lost.sit.id));
  assert.equal((res as { status: string }).status, "executed_unverified");
  const after = lost.sys.store.get(lost.sit.id);
  assert.equal(after.state, "needs_user");
  assert.equal(after.stateCause, "WRITEBACK_NOT_FOUND");
  assert.equal(lost.sys.receipts.length, 0, "no receipt claims success that was not confirmed");
});

test("14 receipt and feedback: an edit becomes a new version, and both the edit and the approval are recorded", () => {
  const { sys, sit } = scenario();
  const shown = sys.proposals.latest(sit.id)!;
  const edited = decide(sys, SESSION, { kind: "edit", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, body: "Hi Marta,\n\nThe migration completes 15 November.\n\nBest,\nSam" });
  assert.ok(edited.ok);
  const next = sys.proposals.latest(sit.id)!;
  assert.equal(next.version, shown.version + 1);
  assert.equal(next.origin, "edited_by_user");
  assert.equal(shown.status, "withdrawn");
  // The old version can no longer be approved.
  const stale = decide(sys, SESSION, { kind: "approve", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, contentHash: shown.contentHash });
  assert.deepEqual((stale as { reasons: string[] }).reasons, ["STALE_PROPOSAL"]);

  assert.ok(decide(sys, SESSION, approvePayload(sys, sit.id)).ok);
  const receipt = sys.receipts[0]!;
  assert.equal(receipt.proposalVersion, next.version);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.approvedBy, SESSION.userId);
  const feedback = sys.log.events.filter((e) => e.source === "user").map((e) => e.meta.descriptor!);
  assert.ok(feedback.some((f) => f.kind === "edit" && typeof f.lengthDelta === "number"));
  assert.ok(feedback.some((f) => f.kind === "approve" && f.edited === true));
});

test("15 presence quiets: after resolution with live leases every presence is dim and the canvas is CLEAR", () => {
  const { sys, sit } = scenario();
  decide(sys, SESSION, approvePayload(sys, sit.id));
  const after = sys.store.get(sit.id);
  assert.equal(after.state, "resolved");
  assert.equal(after.resolution, "by_user_action");
  assert.equal(after.stateCause, "ANSWERED_VIA_XAVIOUR");
  const c = canvas(sys, SESSION);
  assert.equal(c.status, "CLEAR");
  assert.equal(c.message, "Nothing needs you.");
  assert.deepEqual(Object.values(c.presences), ["dim", "dim", "dim", "dim", "dim"]);
  assert.equal(c.quietWork, 1);
  const d = derive(sys.correlator, sys.items, sys.graph, sit.id);
  assert.equal(d.asks[0]!.status, "answered_by_user");
  assert.equal(d.commitments[0]!.status, "fulfilled");
});

test("16 stale proposal: new activity after the proposal's basis refuses the approval and offers a new version", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  sys.provider.put(structuredClone(LATER_INBOUND)); // arrived at the provider; Xaviour has not seen it yet
  const res = decide(sys, SESSION, payload);
  assert.equal(res.ok, false);
  assert.deepEqual((res as { reasons: string[] }).reasons, ["CONTAINER_CHANGED"]);
  assert.equal(sys.provider.calls.sends, 0);
  const current = (res as { current: { proposalVersion: number; contextVersion: number } }).current;
  assert.ok(current.proposalVersion > payload.proposalVersion, "a fresh version is offered");
  assert.ok(current.contextVersion > payload.contextVersion);
  assert.equal(sys.proposals.get(payload.proposalId, payload.proposalVersion)!.status, "stale");
  // The old payload stays unusable; the new one works.
  assert.equal(decide(sys, SESSION, payload).ok, false);
  assert.equal(decide(sys, SESSION, approvePayload(sys, sit.id)).ok, true);
});

test("17 replied outside Xaviour: the user's own message resolves the ask and withdraws the proposal", () => {
  const { sys, sit } = scenario();
  const shown = sys.proposals.latest(sit.id)!;
  arrive(sys, [USER_REPLY_ELSEWHERE]);
  const after = sys.store.get(sit.id);
  assert.equal(after.state, "resolved");
  assert.equal(after.stateCause, "ANSWERED_BY_USER_ELSEWHERE");
  assert.ok(["stale", "withdrawn"].includes(shown.status));
  assert.equal(sys.proposals.latest(sit.id)!.status === "presented", false);
  assert.equal(sys.provider.calls.sends, 0);
  assert.equal(decide(sys, SESSION, { kind: "approve", situationId: sit.id, proposalId: shown.id, proposalVersion: shown.version, contextVersion: sit.contextVersion, contentHash: shown.contentHash }).ok, false);
});

test("21 unknown outcome: the Situation returns to the user and the send is never retried blindly", () => {
  const { sys, sit } = scenario();
  sys.provider.failSend = "after_start_unknown";
  const payload = approvePayload(sys, sit.id);
  const res = decide(sys, SESSION, payload);
  assert.deepEqual((res as { reasons: string[] }).reasons, ["EXECUTION_OUTCOME_UNKNOWN"]);
  assert.equal(sys.provider.calls.sends, 1);
  const after = sys.store.get(sit.id);
  assert.equal(after.state, "needs_user");
  assert.equal(after.hold, "EXECUTION_OUTCOME_UNKNOWN");
  sys.provider.failSend = "none";
  decide(sys, SESSION, payload); // a second tap must not send again
  assert.equal(sys.provider.calls.sends, 1);
  assert.equal(sys.executor.executions.filter((e) => e.state === "UNKNOWN_NEEDS_RECONCILE").length, 1);
  assert.equal(sys.executor.confirmations.filter((c) => !c.consumedBy).length, 0, "after an unknown outcome the confirmation stays spent");
  assert.equal(sys.receipts.length, 0);
});

test("28 human origin is derived by the server: a client cannot supply or forge it", () => {
  const { sys, sit } = scenario();
  const payload = approvePayload(sys, sit.id);
  const none = () => assert.equal(sys.provider.calls.sends + sys.provider.calls.drafts + sys.executor.proposals.length + sys.decisions.length, 0);

  for (const forged of [{ origin: "human" }, { origin: "user" }, { authority: "delegated" }, { confirmed: true }]) {
    const res = decide(sys, SESSION, { ...payload, ...forged });
    assert.equal((res as { error: string }).error, "invalid_decision");
    assert.match((res as { reasons: string[] }).reasons[0]!, /^UNKNOWN_FIELD:/);
    none();
  }
  assert.equal((decide(sys, null, payload) as { error: string }).error, "unauthenticated");
  assert.equal((decide(sys, OTHER_SESSION, payload) as { error: string }).error, "not_found", "another user's session cannot act on it");
  assert.deepEqual((decide(sys, SESSION, { ...payload, contentHash: "0".repeat(64) }) as { reasons: string[] }).reasons, ["CONTENT_MISMATCH"]);
  assert.deepEqual((decide(sys, SESSION, { ...payload, contextVersion: payload.contextVersion - 1 }) as { reasons: string[] }).reasons, ["STALE_CONTEXT"]);
  none();
  // The Executor has its own gate too: a send proposed with a non-user origin is refused outright.
  const direct = sys.executor.propose(SESSION, { type: "SEND_EMAIL", accountId: ACC.gmail, containerId: "th-1", draftId: "x", revision: "y" }, "ai_recommendation");
  assert.equal(direct.ok, false);

  // A verified, authenticated decision is the only thing that creates the human-origin send.
  assert.equal(decide(sys, SESSION, payload).ok, true);
  const send = sys.executor.proposals.find((p) => p.type === "SEND_EMAIL")!;
  assert.equal(send.origin, "user");
  const record = sys.decisions[0]!;
  assert.deepEqual([record.userId, record.proposalVersion, record.contentHash, record.sendProposalId], [SESSION.userId, payload.proposalVersion, payload.contentHash, send.id]);
  assert.ok(sys.turns.some((t) => t.notes.includes("HUMAN_ORIGIN_DERIVED_BY_SERVER")));
});
