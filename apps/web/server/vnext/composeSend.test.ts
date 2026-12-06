/**
 * The composer's send (server/vnext/composeSend.ts) over a fake action engine that behaves like the real one on the
 * points that matter: proposals record the body hash, executions carry Gmail refs, confirmation is consumed once,
 * Gmail consumes the draft on send. Every refusal must happen before the engine is asked to send anything.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { AuthenticatedUser } from "../identity";
import type { ExecutionRecord, ProposalRecord } from "../actions/repository";
import { composeGuard, confirmSend, contentHashOf, prepareRequestOf, prepareSend, sendRequestOf, type ComposeSendDeps } from "./composeSend";
import type { UserSystem } from "./data";

const U: AuthenticatedUser = { tenantId: "t1", userId: "u1", sessionId: "s1" };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** A system whose party graph knows one person with an address and one without. */
function loadedWith(): UserSystem {
  const parties = new Map([["p1", { id: "p1", display: "Jonas Weber" }], ["p2", { id: "p2", display: "No Address" }]]);
  const graph = { parties, identityOf: (id: string) => (id === "p1" ? "jonas@example.com" : null) };
  return { sys: { graph } as unknown as UserSystem["sys"], session: { tenantId: U.tenantId, userId: U.userId } };
}

/** The fake engine: records every call so a test can assert what reached it (and what did not). */
function fakeEngine(opts: { sendOutcome?: "ok" | "unknown" | "refused" | "already"; draftFails?: boolean } = {}) {
  const proposals = new Map<string, ProposalRecord>();
  const executions = new Map<string, ExecutionRecord[]>();
  const calls: string[] = [];
  let n = 0, drafts = new Map<string, string>(), confirmed = new Set<string>();
  const deps: ComposeSendDeps = {
    now: () => Date.parse("2026-10-08T09:00:00.000Z"),
    accountContext: async () => ({ account: { id: "acc-1", email: "me@self.example" } } as never),
    propose: async (_u, accountId, input) => {
      const a = input.action as { type: "COMPOSE_DRAFT" | "SEND_EMAIL"; params: Record<string, unknown> };
      calls.push(`propose:${a.type}`);
      if (a.type === "COMPOSE_DRAFT" && !(a.params.to as string[]).length) return { ok: false, outcome: "invalid_params", reason: "no recipients" };
      const { body, ...rest } = a.params as { body?: string };
      const id = `prop-${++n}`;
      const rec: ProposalRecord = { id, tenantId: U.tenantId, userId: U.userId, googleAccountId: accountId, actionType: a.type, resourceType: "gmail", resourceRefs: [], params: rest, policyDecision: "x", confirmationRequired: a.type === "SEND_EMAIL", origin: input.origin, aiUsed: false, status: "PROPOSED", evidence: body !== undefined ? [{ bodyChars: body.length, bodySha256: sha(body) }] : [], createdAt: "", expiresAt: "2099-01-01T00:00:00.000Z" } as ProposalRecord;
      proposals.set(id, rec);
      return { ok: true, proposal: rec, outcome: "PROPOSABLE" as never, confirmationRequired: rec.confirmationRequired };
    },
    confirm: async (_u, id) => { calls.push(`confirm:${id}`); confirmed.add(id); return { ok: true, confirmationId: `c-${id}` }; },
    execute: async (_u, id, o = {}) => {
      const p = proposals.get(id)!;
      calls.push(`execute:${p.actionType}:${o.idempotencyKey ?? ""}`);
      const exec = (state: ExecutionRecord["state"], ref: Record<string, unknown> | null): ExecutionRecord => ({ id: `ex-${id}`, proposalId: id, actionType: p.actionType, idempotencyKey: o.idempotencyKey ?? "", state, result: null, errorClass: null, googleResourceRef: ref, reversalOf: null, reversedBy: null, attempts: 1, createdAt: "", completedAt: "2026-10-08T09:00:01.000Z", verification: null, verifiedAt: null } as ExecutionRecord);
      if (p.actionType === "COMPOSE_DRAFT") {
        if (opts.draftFails) return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: "bad address" } as never;
        assert.equal(o.clientBody !== undefined && sha(o.clientBody) === (p.evidence[0] as { bodySha256: string }).bodySha256, true, "the body re-supplied must hash to what was proposed");
        const e = exec("SUCCEEDED", { draftId: "d-1", messageId: "rev-1", threadId: "th-1", toCount: (p.params.to as string[]).length, ccCount: 0 });
        executions.set(id, [e]); drafts.set("d-1", "rev-1"); p.status = "EXECUTED";
        return { ok: true, status: "executed", execution: e, executedIds: ["d-1"], skipped: [] } as never;
      }
      assert.equal(confirmed.has(id), true, "a send executes only after its confirmation");
      const params = p.params as { draftId: string; messageId: string };
      if (!drafts.has(params.draftId)) return { ok: false, status: "refused", outcome: "INVALID_RESOURCE", reason: "Draft not found in this connected account." } as never;
      if (drafts.get(params.draftId) !== params.messageId) return { ok: false, status: "refused", outcome: "STALE_RESOURCE", reason: "Draft changed since you reviewed it — review again." } as never;
      if (opts.sendOutcome === "unknown") return { ok: false, status: "needs_reconcile", execution: exec("UNKNOWN_NEEDS_RECONCILE", null), reason: "unknown" } as never;
      if (opts.sendOutcome === "refused") return { ok: false, status: "refused", outcome: "CONFIRMATION_REQUIRED", reason: "Confirmation required." } as never;
      drafts.delete(params.draftId); // Gmail consumes the draft on send
      const e = exec("SUCCEEDED", { draftId: params.draftId, messageId: "sent-1", threadId: "th-1", toCount: 1, ccCount: 0 });
      executions.set(id, [e]); p.status = "EXECUTED";
      return { ok: true, status: opts.sendOutcome === "already" ? "already_executed" : "executed", execution: e, executedIds: ["sent-1"], skipped: [] } as never;
    },
    getProposal: async (_u, id) => proposals.get(id) ?? null,
    listExecutionsForProposal: async (_u, id) => executions.get(id) ?? [],
    getDraft: async (_c, id) => (drafts.has(id) ? ({ draftId: id, messageId: drafts.get(id)!, threadId: "th-1", to: ["jonas@example.com"], cc: [], subject: "Hi" } as never) : null),
  };
  return { deps, calls, proposals, drafts };
}

const REQ = { recipients: [{ ref: "ref-unused" }], subject: "Thursday", body: "Could we move the demo to 3pm?\nI can bring the figures." };

describe("composer send: prepare (a real draft through the engine)", () => {
  it("bounds the request: recipients 1..6 as refs or addresses, subject and body present and capped, plain text", () => {
    assert.equal(prepareRequestOf(null), null);
    assert.equal(prepareRequestOf({ recipients: [], subject: "a", body: "b" }), null);
    assert.equal(prepareRequestOf({ recipients: [{ address: "not-an-address" }], subject: "a", body: "b" }), null);
    assert.equal(prepareRequestOf({ recipients: [{ address: "x@y.io" }], subject: "", body: "b" }), null);
    assert.equal(prepareRequestOf({ recipients: [{ address: "x@y.io" }], subject: "a", body: "b".repeat(2001) }), null);
    assert.deepEqual(prepareRequestOf({ recipients: [{ address: " X@Y.io " }, { ref: "0123456789abcdef" }], subject: "  a  b ", body: "c\r\nd" }), { recipients: [{ address: "x@y.io" }, { ref: "0123456789abcdef" }], subject: "a b", body: "c\nd" });
    assert.deepEqual(composeGuard([{ name: "x", address: "x@y.io" }], "Hi", "<b>bold</b>"), ["MARKUP"]);
    assert.deepEqual(composeGuard([{ name: "No Address", address: null }], "Hi", "ok"), ["RECIPIENT_ADDRESS_UNKNOWN"]);
    assert.deepEqual(composeGuard([{ name: "x", address: "x@y.io" }], "Hi", "fine, with a link https://example.com and a number 12345678"), [], "the user's own words may carry links and numbers");
  });
  it("resolves a party reference server-side, creates the draft with origin user, and returns the review binding", async () => {
    const { deps, calls } = fakeEngine();
    const { partyRef } = await import("../../../../vnext/src/api/compose.ts");
    const r = await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ ref: partyRef(U.tenantId, "p1") }, { address: "ana@example.org" }] }, false, deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body as { review: { draftProposalId: string; draftId: string; revision: string; to: { name: string; address: string }[]; contentHash: string }; sendsEnabled: boolean };
    assert.deepEqual(b.review.to, [{ name: "Jonas Weber", address: "jonas@example.com" }, { name: "ana@example.org", address: "ana@example.org" }]);
    assert.equal(b.review.draftId, "d-1"); assert.equal(b.review.revision, "rev-1"); assert.equal(b.sendsEnabled, false);
    assert.equal(b.review.contentHash, contentHashOf(["jonas@example.com", "ana@example.org"], "Thursday", sha(REQ.body)));
    assert.deepEqual(calls, ["propose:COMPOSE_DRAFT", "execute:COMPOSE_DRAFT:vnext:compose:draft"], "no send is proposed by prepare");
  });
  it("refuses an unknown reference (400), a person without an address and markup (409) before the engine is named", async () => {
    const { deps, calls } = fakeEngine();
    const { partyRef } = await import("../../../../vnext/src/api/compose.ts");
    assert.equal((await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ ref: "0000000000000000" }] }, true, deps)).status, 400);
    const noAddr = await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ ref: partyRef(U.tenantId, "p2") }] }, true, deps);
    assert.equal(noAddr.status, 409); assert.deepEqual((noAddr.body as { reasons: string[] }).reasons, ["RECIPIENT_ADDRESS_UNKNOWN"]);
    assert.equal((await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ address: "a@b.io" }], body: "<script>" }, true, deps)).status, 409);
    assert.deepEqual(calls, []);
  });
  it("a draft the engine refuses is reported as refused, nothing else attempted", async () => {
    const { deps, calls } = fakeEngine({ draftFails: true });
    const r = await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ address: "a@b.io" }] }, true, deps);
    assert.equal(r.status, 409); assert.deepEqual((r.body as { reasons: string[] }).reasons, ["INVALID_RESOURCE"]);
    assert.deepEqual(calls, ["propose:COMPOSE_DRAFT", "execute:COMPOSE_DRAFT:vnext:compose:draft"]);
  });
});

async function prepared(opts: Parameters<typeof fakeEngine>[0] = {}) {
  const f = fakeEngine(opts);
  const r = await prepareSend(U, loadedWith(), { ...REQ, recipients: [{ address: "jonas@example.com" }] }, true, f.deps);
  assert.equal(r.status, 200);
  const review = (r.body as { review: { draftProposalId: string; draftId: string; revision: string; contentHash: string } }).review;
  f.calls.length = 0;
  return { ...f, review: { draftProposalId: review.draftProposalId, draftId: review.draftId, revision: review.revision, contentHash: review.contentHash } };
}

describe("composer send: the final confirmation", () => {
  it("bounds the send body to ids and a 64-hex hash", () => {
    assert.equal(sendRequestOf({ draftProposalId: "p", draftId: "d", revision: "r", contentHash: "zz" }), null);
    assert.equal(sendRequestOf({ draftProposalId: "p", draftId: "d/x", revision: "r", contentHash: "a".repeat(64) }), null);
    assert.deepEqual(sendRequestOf({ draftProposalId: "p", draftId: "d", revision: "r", contentHash: "a".repeat(64), extra: 1 }), { draftProposalId: "p", draftId: "d", revision: "r", contentHash: "a".repeat(64) });
  });
  it("sends are off: refused before any lookup; nothing reaches the engine", async () => {
    const { deps, calls, review } = await prepared();
    const r = await confirmSend(U, review, false, deps);
    assert.equal(r.status, 409); assert.deepEqual((r.body as { reasons: string[] }).reasons, ["SENDS_DISABLED"]); assert.deepEqual(calls, []);
  });
  it("sends exactly once: propose → explicit confirmation → execute, the receipt carries Gmail's message id, the draft is gone", async () => {
    const { deps, calls, review, drafts } = await prepared();
    const r = await confirmSend(U, review, true, deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body as { result: { ok: boolean; status: string; verified: boolean }; receipt: { messageId: string; to: string[]; subject: string } };
    assert.deepEqual(b.result, { ok: true, status: "executed", verified: true });
    assert.equal(b.receipt.messageId, "sent-1"); assert.deepEqual(b.receipt.to, ["jonas@example.com"]); assert.equal(b.receipt.subject, "Thursday");
    assert.deepEqual(calls, ["propose:SEND_EMAIL", "confirm:prop-2", "execute:SEND_EMAIL:vnext:send:d-1"]);
    assert.equal(drafts.has("d-1"), false);
    // A second confirmation of the same review: the draft no longer exists at Gmail → refused, nothing sent again.
    const again = await confirmSend(U, review, true, deps);
    assert.equal(again.status, 409); assert.deepEqual((again.body as { reasons: string[] }).reasons, ["INVALID_RESOURCE"]);
  });
  it("a confirmation bound to other content or another revision is refused before the engine is asked", async () => {
    const { deps, calls, review } = await prepared();
    const other = await confirmSend(U, { ...review, contentHash: sha("something else") }, true, deps);
    assert.equal(other.status, 409); assert.deepEqual((other.body as { reasons: string[] }).reasons, ["STALE_CONTENT"]);
    const rev = await confirmSend(U, { ...review, revision: "rev-2" }, true, deps);
    assert.equal(rev.status, 409); assert.deepEqual((rev.body as { reasons: string[] }).reasons, ["STALE_REVISION"]);
    assert.equal((await confirmSend(U, { ...review, draftProposalId: "prop-999" }, true, deps)).status, 404);
    assert.deepEqual(calls, []);
  });
  it("an edited draft (Gmail rotated the revision) is refused by the engine's own check; the response says so", async () => {
    const { deps, review, drafts } = await prepared();
    drafts.set("d-1", "rev-edited");
    const r = await confirmSend(U, review, true, deps);
    assert.equal(r.status, 409); assert.deepEqual((r.body as { reasons: string[] }).reasons, ["STALE_RESOURCE"]);
  });
  it("an unknown provider outcome is reported as unknown (202), never retried here", async () => {
    const { deps, review } = await prepared({ sendOutcome: "unknown" });
    const r = await confirmSend(U, review, true, deps);
    assert.equal(r.status, 202); assert.deepEqual((r.body as { result: unknown }).result, { ok: false, status: "unknown" });
  });
  it("a replayed execution slot reads as already sent, with the same receipt", async () => {
    const { deps, review } = await prepared({ sendOutcome: "already" });
    const r = await confirmSend(U, review, true, deps);
    assert.equal(r.status, 200); assert.equal((r.body as { result: { status: string } }).result.status, "already_executed");
  });
});
