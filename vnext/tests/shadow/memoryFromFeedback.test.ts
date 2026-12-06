/**
 * Memory rules from the Dock's buttons (phase 2, option 1): only the pilot owner, only "Not important to me" and
 * "Bring back", kind from the shadow reading or "any", never for a personal mailbox. No database: a scripted writer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryFromFeedback, type MemoryWriter } from "../../../apps/web/server/vnext/memoryFromFeedback.ts";

const owner = { tenantId: "t1", userId: "u1" }, env = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" };
const ev = (id: string, author: string, at: string) => ({ id, occurredAt: at, meta: { author } });
const sysWith = (events: ReturnType<typeof ev>[]) => ({ correlator: { eventsOf: () => events } }) as never;
const ids = { toMemory: new Map(), toDurable: new Map([["evt-1", "11111111-1111-4111-8111-111111111111"], ["evt-2", "22222222-2222-4222-8222-222222222222"]]) };
function writer(read: { kind: string; stakes: string; consequence?: string } | null, revoked = 1) {
  const calls: unknown[] = [];
  const w: MemoryWriter = { briefKindOf: async (x) => { calls.push(["read", x]); return read ? { consequence: "service_or_access_loss", ...read } : null; }, addMemoryRule: async (r) => { calls.push(["add", r]); }, revokeMemoryRulesFrom: async (k) => { calls.push(["revoke", k]); return revoked; } };
  return { w, calls };
}
const nu = [ev("evt-1", "Banco <no-reply@example.com.mx>", "2026-05-13T10:00:00Z")];

test("off for everyone but the pilot owner, and for other buttons", async () => {
  const { w, calls } = writer({ kind: "identity_or_verification", stakes: "high" });
  assert.equal((await memoryFromFeedback({ tenantId: "t1", userId: "other" }, w, sysWith(nu), ids, "correction", "s-1", { correction: "not_important", remember: true }, env)).outcome, "off");
  assert.equal((await memoryFromFeedback(owner, w, sysWith(nu), ids, "correction", "s-1", { correction: "already_handled" }, env)).outcome, "ignored");
  assert.equal((await memoryFromFeedback(owner, w, sysWith(nu), ids, "decision", "s-1", { action: "acknowledge" }, env)).outcome, "ignored");
  assert.equal(calls.length, 0);
});

test("Not important to me remembers this sender and the kind the shadow read, tied to the card", async () => {
  const { w, calls } = writer({ kind: "identity_or_verification", stakes: "ordinary" });
  const r = await memoryFromFeedback(owner, w, sysWith(nu), ids, "correction", "s-1", { correction: "not_important", remember: true }, env);
  assert.deepEqual(r, { outcome: "remembered", senderDomain: "example.com.mx", kind: "identity_or_verification" });
  assert.deepEqual(calls.at(-1), ["add", { senderDomain: "example.com.mx", kind: "identity_or_verification", situationKey: "11111111-1111-4111-8111-111111111111" }]);
});

test("a card the shadow never read gives a rule for any kind from that sender", async () => {
  const { w } = writer(null);
  assert.deepEqual(await memoryFromFeedback(owner, w, sysWith(nu), ids, "correction", "s-1", { correction: "not_important", remember: true }, env), { outcome: "remembered", senderDomain: "example.com.mx", kind: "any" });
});

test("nothing is remembered for a personal mailbox or for an item the floor protects", async () => {
  const { w, calls } = writer({ kind: "message_from_a_person", stakes: "ordinary" });
  assert.equal((await memoryFromFeedback(owner, w, sysWith([ev("evt-1", "Sam <sam@yahoo.com>", "2026-05-13T10:00:00Z")]), ids, "correction", "s-1", { correction: "not_important", remember: true }, env)).outcome, "not_offered");
  const { w: w2 } = writer({ kind: "security_alert", stakes: "high" });
  assert.equal((await memoryFromFeedback(owner, w2, sysWith(nu), ids, "correction", "s-1", { correction: "not_important", remember: true }, env)).outcome, "not_offered");
  assert.ok(!calls.some((c) => (c as unknown[])[0] === "add"));
});

test("a tax notice with a stated financial or legal consequence is never turned into a rule", async () => {
  const { w } = writer({ kind: "statement_or_document", stakes: "high", consequence: "financial_or_legal" });
  assert.equal((await memoryFromFeedback(owner, w, sysWith([ev("evt-1", "Tax Office <noreply@taxoffice.example>", "2026-05-13T10:00:00Z")]), ids, "correction", "s-1", { correction: "not_important", remember: true }, env)).outcome, "not_offered");
});

test("the newest message names the sender", async () => {
  const { w } = writer(null);
  const two = [ev("evt-1", "old@first-sender.com", "2026-05-01T10:00:00Z"), ev("evt-2", "new@second-sender.com", "2026-05-02T10:00:00Z")];
  assert.equal((await memoryFromFeedback(owner, w, sysWith(two), ids, "correction", "s-1", { correction: "not_important", remember: true }, env)).senderDomain, "second-sender.com");
});

test("Bring back on the card forgets the rule it created", async () => {
  const { w, calls } = writer(null, 1);
  assert.equal((await memoryFromFeedback(owner, w, sysWith(nu), ids, "correction", "s-1", { correction: "this_is_mine" }, env)).outcome, "forgotten");
  assert.deepEqual(calls, [["revoke", "11111111-1111-4111-8111-111111111111"]]);
  const { w: none } = writer(null, 0);
  assert.equal((await memoryFromFeedback(owner, none, sysWith(nu), ids, "correction", "s-1", { correction: "this_is_mine" }, env)).outcome, "ignored");
});

// Release 110: ignoring one email never makes a rule; only the owner's explicit "remember this" does.
test("a bare 'not important' (no remember) teaches nothing, whatever the card", async () => {
  const added: unknown[] = [];
  const w = { briefKindOf: async () => null, addMemoryRule: async (r: unknown) => { added.push(r); }, revokeMemoryRulesFrom: async () => 0 };
  const owner = { tenantId: "t1", userId: "u1" }, env = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1" };
  const sys = { correlator: { eventsOf: () => [{ id: "evt-1", occurredAt: "2026-05-13T10:00:00Z", meta: { author: "Banco <no-reply@example.com.mx>" } }] } } as never;
  const ids = { toDurable: new Map([["evt-1", "00000000-0000-4000-8000-000000000001"]]), situationKeys: new Map() } as never;
  for (const body of [{ correction: "not_important" }, { correction: "not_important", remember: false }, { correction: "not_important", remember: "true" }])
    assert.deepEqual(await memoryFromFeedback(owner, w as never, sys, ids, "correction", "s-1", body, env), { outcome: "ignored" });
  assert.equal(added.length, 0);
});
