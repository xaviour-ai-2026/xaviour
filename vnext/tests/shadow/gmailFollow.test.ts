/**
 * Gmail follow-through (21 Nov 2026): closing a card archives and marks read that card's messages in Gmail, and Undo
 * reverses exactly that. Proved here against a scripted action engine (no Gmail, no database):
 *   - which requests count as closing a card, which as bringing it back, and which as neither;
 *   - which messages belong to a card (other people's mail only, never the user's own);
 *   - off unless the switch is on and the user is a Brief user; nothing happens for a card without mail;
 *   - archive, then mark read; Undo reverses both, newest first, and waits for a close still under way;
 *   - a failing engine never throws into the request;
 *   - after a restart Undo still reverses exactly what was done, from the stored records (22 Nov 2026); only when
 *     there is no record at all does it fall back to "back into the inbox" for mail carrying our label;
 *   - nothing is written to Gmail before the user has said yes to the one-time notice.
 * Every name is invented.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";
import { followHeader } from "../../../apps/web/server/vnext/briefPrefs.ts";
import { afterDecision, followAgreed, followKind, followOn, followPlan, resetFollow, type FollowDeps } from "../../../apps/web/server/vnext/gmailFollow.ts";

const ANA = { tenantId: "t2", userId: "ana", sessionId: "s" };
const ON = { XAVIOUR_VNEXT_BRIEF_USERS: "all", XAVIOUR_VNEXT_BRIEF_PAGE: "on", XAVIOUR_VNEXT_GMAIL_FOLLOW: "on" };
function sys() { const s = build(); arrive(s, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return s; }
function withMail(s: ReturnType<typeof sys>) {
  for (const sit of s.store.all(s.session)) { const plan = followPlan(s, sit.id); if (plan) return { id: sit.id, plan }; }
  throw new Error("the fixture has no card with mail");
}
function engine(opts: { fail?: boolean; slowMs?: number; starred?: string[]; labelled?: string[]; inInbox?: string[]; noLabel?: boolean; off?: boolean; undoFails?: number; recorded?: string[] | null | "throws" } = {}) {
  const calls: string[] = [], keys: string[] = []; let n = 0, undoFails = opts.undoFails ?? 0;
  const deps: FollowDeps = {
    now: () => 1_000 + n,
    propose: (async (_u: unknown, accountId: string, input: { action: { type: string; params: { messageIds: string[]; label?: string } } }) => {
      if (opts.fail) throw new Error("gmail away");
      calls.push(`propose:${input.action.type}:${input.action.params.messageIds.length}:${input.action.params.label ?? "-"}:${accountId ? "acct" : "none"}`);
      return { ok: true, proposal: { id: `p${++n}:${input.action.type}` }, outcome: "ALLOWED_BY_POLICY", confirmationRequired: false };
    }) as never,
    execute: (async (_u: unknown, proposalId: string, o: { idempotencyKey: string }) => {
      if (opts.slowMs) await new Promise((ok) => setTimeout(ok, opts.slowMs));
      calls.push(`execute:${proposalId.split(":")[1]}:${o.idempotencyKey.split(":").pop()}`); keys.push(o.idempotencyKey);
      return { ok: true, status: "executed", execution: { id: `x-${proposalId}` }, executedIds: ["m1"], skipped: [] };
    }) as never,
    undo: (async (_u: unknown, executionId: string) => { if (undoFails > 0) { undoFails--; calls.push(`undofail:${executionId.split(":")[1]}`); return { ok: false, status: "failed", reason: "gmail away" }; } calls.push(`undo:${executionId.split(":")[1]}`); return { ok: true }; }) as never,
    allowed: async () => !opts.off,
    // The stored records. Default null = "cannot be read", so the older tests exercise the in-process stand-in.
    recorded: async (_u, cardKey) => { if (opts.recorded === "throws") throw new Error("db away"); if (opts.recorded === undefined) return null; calls.push(`recorded:${cardKey}`); return opts.recorded; },
    read: async (_u, _a, ids) => ({ labelId: opts.noLabel ? null : "Label_done", rows: ids.map((id) => ({ id, labelIds: [...(opts.starred?.includes(id) ? ["STARRED"] : []), ...(opts.labelled?.includes(id) ? ["Label_done"] : []), ...(opts.inInbox?.includes(id) ? ["INBOX"] : [])] })) }),
  };
  return { deps, calls, keys };
}

test("which requests close a card, which bring it back, and which are neither", () => {
  assert.equal(followKind("decision", { action: "acknowledge", close: true }), "close");
  assert.equal(followKind("decision", { action: "confirm_settled" }), "close");
  assert.equal(followKind("correction", { correction: "already_handled" }), "close");
  assert.equal(followKind("correction", { correction: "not_important" }), "close");
  assert.equal(followKind("correction", { correction: "this_is_mine" }), "reopen");
  for (const [verb, body] of [["decision", { action: "acknowledge" }], ["decision", { action: "defer", until: "2026-11-22" }], ["decision", { action: "still_open" }], ["decision", { action: "mark_read" }],
    ["correction", { correction: "xaviour_got_this_right" }], ["correction", { correction: "not_mine" }], ["insight", {}], ["decision", null]] as const) {
    assert.equal(followKind(verb, body), null, `${verb} ${JSON.stringify(body)} leaves Gmail alone`);
  }
});

test("a card's messages: other people's mail only, one account, never the user's own; a card without mail has none", () => {
  const s = sys(), { id, plan } = withMail(s);
  const events = s.correlator.eventsOf(id).filter((e) => e.source === "gmail");
  assert.ok(plan.accountId);
  assert.ok(plan.messageIds.length >= 1 && plan.messageIds.length <= 100);
  assert.equal(new Set(plan.messageIds).size, plan.messageIds.length, "no message twice");
  for (const m of plan.messageIds) { const e = events.find((x) => x.providerRef.objectId === m)!; assert.equal(s.graph.isSelf(e.meta.author), false, "the user's own sent mail is never relabelled"); }
  assert.equal(followPlan(s, "no-such-card"), null);
});

test("off unless the switch is on and the user has the Brief; then: archive under our label, mark read, and nothing else", async () => {
  resetFollow();
  const s = sys(), { id, plan } = withMail(s), close = { action: "acknowledge", close: true };
  assert.equal(followOn(ANA, {}), false);
  assert.equal(followOn(ANA, { ...ON, XAVIOUR_VNEXT_GMAIL_FOLLOW: "true" }), false, "exactly 'on'");
  assert.equal(followOn(ANA, { ...ON, XAVIOUR_VNEXT_BRIEF_PAGE: "off" }), false);
  const off = engine();
  assert.equal(afterDecision(ANA, s, "decision", id, close, {}, off.deps), null);
  assert.equal(afterDecision(ANA, s, "decision", id, { action: "defer" }, ON, off.deps), null, "not a closing action");
  assert.equal(afterDecision(ANA, s, "decision", "no-such-card", close, ON, off.deps), null, "no mail, nothing to do");
  assert.deepEqual(off.calls, []);
  const on = engine();
  const started = afterDecision(ANA, s, "decision", id, close, ON, on.deps);
  assert.deepEqual(on.calls, [], "nothing has run yet when the route answers: the work starts afterwards");
  await started;
  assert.deepEqual(on.calls, [`propose:ARCHIVE_MESSAGE:${plan.messageIds.length}:Xaviour/Done:acct`, "execute:ARCHIVE_MESSAGE:ARCHIVE_MESSAGE", `propose:MARK_READ:${plan.messageIds.length}:-:acct`, "execute:MARK_READ:MARK_READ"]);
});

test("Undo reverses exactly what was done, newest first, and waits for a close that is still under way", async () => {
  resetFollow();
  const s = sys(), { id } = withMail(s), e = engine({ slowMs: 15 });
  void afterDecision(ANA, s, "decision", id, { action: "acknowledge", close: true }, ON, e.deps);
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, e.deps);   // pressed at once
  const undoAt = e.calls.findIndex((c) => c.startsWith("undo")), lastExecute = e.calls.lastIndexOf("execute:MARK_READ:MARK_READ");
  assert.ok(lastExecute > -1 && undoAt > lastExecute, "the undo starts only after both writes have finished");
  assert.deepEqual(e.calls.slice(undoAt), ["undo:MARK_READ", "undo:ARCHIVE_MESSAGE"], "unread comes back first, then the inbox");
  const before = e.calls.length;
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, e.deps);
  assert.deepEqual(e.calls.slice(before).filter((c) => c.startsWith("undo")), [], "a second Undo has nothing left to reverse by record");
});

test("a failing engine never throws into the request; with nothing remembered, Undo brings the card's mail back by label", async () => {
  resetFollow();
  const s = sys(), { id, plan } = withMail(s), bad = engine({ fail: true });
  await assert.doesNotReject(afterDecision(ANA, s, "decision", id, { action: "confirm_settled" }, ON, bad.deps)!);
  resetFollow();   // what a restart does
  // Only messages that carry OUR label and are out of the inbox come back: nothing else of the card is touched.
  const one = plan.messageIds[0]!, e = engine({ labelled: [one] });
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, e.deps);
  assert.deepEqual(e.calls, ["propose:UNARCHIVE_MESSAGE:1:Xaviour/Done:acct", "execute:UNARCHIVE_MESSAGE:UNARCHIVE_MESSAGE"]);
  for (const [why, o] of [["mail the user archived by hand carries no label of ours", {}], ["the mailbox has no such label at all", { noLabel: true, labelled: [one] }], ["it is already back in the inbox", { labelled: [one], inInbox: [one] }]] as const) {
    resetFollow();
    const none = engine(o as never);
    await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, none.deps);
    assert.deepEqual(none.calls, [], `nothing is brought back when ${why}`);
  }
});

test("a starred message is left exactly as it is; the user's own switch turns the whole thing off", async () => {
  resetFollow();
  const s = sys(), { id, plan } = withMail(s), close = { action: "acknowledge", close: true };
  const all = engine({ starred: plan.messageIds });
  await afterDecision(ANA, s, "decision", id, close, ON, all.deps);
  assert.deepEqual(all.calls, [], "every message of the card is starred: Gmail is not touched");
  resetFollow();
  const off = engine({ off: true });
  await afterDecision(ANA, s, "decision", id, close, ON, off.deps);
  assert.deepEqual(off.calls, [], "switched off in Settings: nothing is proposed or written");
});

test("an Undo that fails is kept and tried again on the next press; a close that changed nothing does not erase the record", async () => {
  resetFollow();
  const s = sys(), { id } = withMail(s), e = engine({ undoFails: 1 });
  await afterDecision(ANA, s, "decision", id, { action: "acknowledge", close: true }, ON, e.deps);
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, e.deps);
  assert.deepEqual(e.calls.filter((c) => c.startsWith("undo")), ["undofail:MARK_READ", "undo:ARCHIVE_MESSAGE"], "one step failed, the other was reversed");
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, e.deps);
  assert.equal(e.calls.filter((c) => c.startsWith("undo")).pop(), "undo:MARK_READ", "the failed step is tried again, and only that one");
});

// The durable map a real user has: every stored event's in-memory id ↔ its UUID. A card's key is its earliest event's.
const KEY = "0b0e6f6e-1111-4222-8333-444455556666";
function idsFor(s: ReturnType<typeof sys>, id: string) {
  const first = s.correlator.eventsOf(id).sort((a, b) => Number(a.id.slice(4)) - Number(b.id.slice(4)))[0]!;
  return { toMemory: new Map([[KEY, first.id]]), toDurable: new Map([[first.id, KEY]]) };
}

test("after a restart or a deploy, Undo reverses exactly what the stored records say: unread first, then the inbox", async () => {
  resetFollow();
  const s = sys(), { id, plan } = withMail(s), ids = idsFor(s, id), first = engine({ recorded: [] });
  const go = (e: ReturnType<typeof engine>, verb: string, body: unknown) => afterDecision(ANA, s, verb, id, body, ON, e.deps, ids);
  await go(first, "decision", { action: "acknowledge", close: true });
  assert.ok(first.keys.every((k) => k.startsWith(`vnext:follow:${KEY}:`)), "each step is stamped with the card's durable key, never its sit-N number");
  resetFollow();   // what a restart does: this process remembers nothing
  const one = plan.messageIds[0]!, e = engine({ recorded: ["x-p1:ARCHIVE_MESSAGE", "x-p2:MARK_READ"], labelled: [one] });
  await go(e, "correction", { correction: "this_is_mine" });
  assert.deepEqual(e.calls, [`recorded:${KEY}`, "undo:MARK_READ", "undo:ARCHIVE_MESSAGE"], "asked by durable key; reversed by record, newest first; the by-label fallback is not used");
  // The records win over this process's own memory (a step another process already reversed is not undone twice).
  resetFollow();
  const both = engine({ recorded: ["x-p1:ARCHIVE_MESSAGE"] });
  await go(both, "decision", { action: "acknowledge", close: true });
  await go(both, "correction", { correction: "this_is_mine" });
  assert.deepEqual(both.calls.filter((c) => c.startsWith("undo")), ["undo:ARCHIVE_MESSAGE"]);
  // A step that could not be reversed stays on record, so the next press tries it again.
  resetFollow();
  const again = engine({ recorded: ["x-p1:ARCHIVE_MESSAGE", "x-p2:MARK_READ"], undoFails: 1 });
  await go(again, "correction", { correction: "this_is_mine" });
  assert.deepEqual(again.calls.filter((c) => c.startsWith("undo")), ["undofail:MARK_READ", "undo:ARCHIVE_MESSAGE"]);
  // Records that cannot be read never throw into the request; with nothing to go by, only our own label is trusted.
  for (const recorded of ["throws", []] as const) {
    resetFollow();
    const none = engine({ recorded: recorded as never, labelled: [one] });
    await assert.doesNotReject(go(none, "correction", { correction: "this_is_mine" })!);
    assert.deepEqual(none.calls.filter((c) => !c.startsWith("recorded")), ["propose:UNARCHIVE_MESSAGE:1:Xaviour/Done:acct", "execute:UNARCHIVE_MESSAGE:UNARCHIVE_MESSAGE"]);
  }
  // A card with no durable key (no stored state) never asks the records: its number could name another card later.
  resetFollow();
  const unkeyed = engine({ recorded: ["x-p1:ARCHIVE_MESSAGE"] });
  await afterDecision(ANA, s, "decision", id, { action: "acknowledge", close: true }, ON, unkeyed.deps);
  resetFollow();
  await afterDecision(ANA, s, "correction", id, { correction: "this_is_mine" }, ON, unkeyed.deps);
  assert.ok(unkeyed.keys.every((k) => k.startsWith(`vnext:follow:unkeyed-${id}:`)), "stamped so that no durable lookup can ever match it");
  assert.equal(unkeyed.calls.some((c) => c.startsWith("recorded") || c.startsWith("undo")), false);
});

test("the one-time notice: Gmail is changed only after an explicit yes; until answered the page is told to ask", () => {
  assert.equal(followAgreed({ gmailFollow: true }), true);
  for (const v of [undefined, null, false, "true", 1, {}]) assert.equal(followAgreed({ gmailFollow: v }), false, `${JSON.stringify(v)} is not a yes`);
  assert.deepEqual(followHeader(undefined), { gmailAsk: true }, "never asked: the page shows the notice");
  assert.deepEqual(followHeader(null), { gmailAsk: true });
  assert.deepEqual(followHeader("true"), { gmailAsk: true }, "only a real yes or no counts as an answer");
  assert.deepEqual(followHeader(true), { gmailFollow: true });
  assert.deepEqual(followHeader(false), { gmailFollow: false }, "a no is an answer: it is not asked again");
});
