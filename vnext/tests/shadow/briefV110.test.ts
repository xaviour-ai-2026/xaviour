/**
 * Release 110 (19 Nov 2026), the server half of the launch-polish pass.
 *   - A card whose newest email is one the owner SENT (Gmail's Sent label, so an alias counts) after someone else wrote
 *     says so (ownerRepliedLast): the Brief page files it under Waiting, never "Needs you".
 *   - A message the owner sent is never a reply target, even from an address the engine does not know as the owner's.
 *   - A People conversation's target skips the owner's Sent and Draft messages by label.
 *   - Settings › Memory: a rule can be paused and switched back on; the list says which are paused.
 * Every name and address is invented; Gmail and the database are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryList, pauseRule, type MemoryStore, type WithMemoryStore } from "../../../apps/web/server/vnext/briefMemory.ts";
import { replyState, replyTarget } from "../../../apps/web/server/vnext/briefStory.ts";
import { pickReplyTarget } from "../../../apps/web/server/vnext/briefThreadReply.ts";
import { ownerRepliedLast, projectSituation } from "../../src/clientProjection.ts";
import { arrive, build, OBJECTS, SCENARIO, SELF, SESSION } from "../fixture.ts";

function world() {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const add = (id: string, thread: string, author: string, at: string, extra: Record<string, unknown> = {}) => {
    if (author !== SELF) sys.graph.add(author, "org", [author], "automated", "deterministic");
    arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: thread, author, participants: [author, SELF], title: "Activate credits: one question", body: "unused", occurredAt: at, ...extra }]);
    return sys.correlator.situationOf(sys.log.byObject(id)!.id)!;
  };
  return { sys, add };
}
const ev = (type: string, at: string, source = "gmail") => ({ type, occurredAt: at, source }) as never;

test("ownerRepliedLast: true only when the owner's sent mail is the newest email after someone else's", () => {
  assert.equal(ownerRepliedLast([ev("message.received", "2026-11-19T14:33:00Z"), ev("message.sent", "2026-11-19T14:54:00Z")]), true);
  assert.equal(ownerRepliedLast([ev("message.sent", "2026-11-19T14:54:00Z"), ev("message.received", "2026-11-19T14:33:00Z")]), true, "by time, not by order");
  assert.equal(ownerRepliedLast([ev("message.sent", "2026-11-19T14:00:00Z"), ev("message.received", "2026-11-19T14:33:00Z")]), false, "they answered: the ball is back");
  assert.equal(ownerRepliedLast([ev("message.sent", "2026-11-19T14:00:00Z"), ev("message.sent", "2026-11-19T15:00:00Z")]), false, "only the owner's own mail: nothing was answered");
  assert.equal(ownerRepliedLast([ev("message.received", "2026-11-19T14:33:00Z")]), false);
  assert.equal(ownerRepliedLast([ev("message.received", "2026-11-19T14:33:00Z"), ev("user.decision", "2026-11-19T15:00:00Z", "user")]), false, "a click is not a reply");
});

test("the card carries it: their 14:33, the owner's 14:54 → ownerRepliedLast; their next message clears it", () => {
  const { sys, add } = world();
  const sit = add("aws1", "th-aws", "dana.lee@aws-startups.example", "2026-11-19T14:33:00.000Z");
  assert.equal(projectSituation(sys, SESSION, sit)!.ownerRepliedLast, undefined);
  add("aws2", "th-aws", SELF, "2026-11-19T14:54:00.000Z");
  assert.equal(projectSituation(sys, SESSION, sit)!.ownerRepliedLast, true);
  add("aws3", "th-aws", "dana.lee@aws-startups.example", "2026-11-19T16:10:00.000Z");
  assert.equal(projectSituation(sys, SESSION, sit)!.ownerRepliedLast, undefined);
});

test("a reply never targets the owner's own sent message; the newest message from someone else stays the target", () => {
  const { sys, add } = world();
  const sit = add("aws1", "th-aws", "dana.lee@aws-startups.example", "2026-11-19T14:33:00.000Z");
  add("aws2", "th-aws", SELF, "2026-11-19T14:54:00.000Z");
  assert.equal(replyTarget(sys, sit)?.objectId, "aws1");
  assert.equal(replyState(sys, sit), "ok");
  // An owner message whose sender address the engine does not know (a send-as alias) but that Gmail marks as Sent.
  const alias = [...sys.correlator.eventsOf(sit)].find((e) => e.providerRef?.objectId === "aws2")!;
  (alias.meta as { author: string }).author = "sam.alias@otherdomain.example";
  assert.equal(alias.type, "message.sent");
  assert.equal(replyTarget(sys, sit)?.objectId, "aws1", "the Sent label decides, not the address");
});

test("People conversation: the owner's Sent and Draft messages are skipped by label, whatever their From says", () => {
  const m = (id: string, email: string, labelIds: string[] = []) => ({ id, from: { email }, labelIds });
  const t = pickReplyTarget([m("m1", "marta@northwind.example", ["INBOX"]), m("m2", "sam.alias@otherdomain.example", ["SENT"]), m("m3", "sam.alias@otherdomain.example", ["DRAFT"])], "sam@syncorp.example", "acc", "18c2f0a1b2c3d4e5");
  assert.equal(t.state === "ok" && t.to.objectId, "m1");
  assert.deepEqual(pickReplyTarget([m("m2", "sam.alias@otherdomain.example", ["SENT"])], "sam@syncorp.example", "acc", "18c2f0a1b2c3d4e5"), { state: "no_message" });
});

test("Memory: the list says what is paused; pause and resume go to the store; bad input never reaches it", async () => {
  const OWNER = { tenantId: "t1", userId: "u1" } as never, PAGE = { XAVIOUR_VNEXT_RECONCILE_USER: "t1:u1", XAVIOUR_VNEXT_BRIEF_PAGE: "on" };
  const ID = "6f1c2a3b-0000-4000-8000-000000000001", calls: unknown[][] = [];
  let answer = 1;
  const s: MemoryStore = { listMemoryRules: async () => [{ id: ID, senderDomain: "shop.example", kind: "any", paused: true }], revokeMemoryRule: async () => 1, setMemoryRulePaused: async (id, paused) => { calls.push([id, paused]); return answer; } };
  const withStore: WithMemoryStore = (_u, fn) => fn(s);
  assert.deepEqual(await memoryList(OWNER, PAGE, withStore), { status: 200, body: { rules: [{ id: ID, senderDomain: "shop.example", kind: "any", paused: true }] } });
  assert.deepEqual(await pauseRule(OWNER, ID.toUpperCase(), { paused: false }, PAGE, withStore), { status: 200, body: { ok: true, paused: false } });
  assert.deepEqual(calls, [[ID, false]]);
  assert.equal((await pauseRule(OWNER, ID, { paused: "yes" }, PAGE, withStore)).status, 400);
  assert.equal((await pauseRule(OWNER, "not-a-uuid", { paused: true }, PAGE, withStore)).status, 404);
  assert.equal((await pauseRule({ tenantId: "t1", userId: "other" } as never, ID, { paused: true }, PAGE, withStore)).status, 404, "pilot owner only");
  assert.equal(calls.length, 1, "nothing else reached the store");
  answer = 0; assert.equal((await pauseRule(OWNER, ID, { paused: true }, PAGE, withStore)).status, 404, "a forgotten or foreign rule");
  answer = -1; assert.equal((await pauseRule(OWNER, ID, { paused: true }, PAGE, withStore)).status, 409, "the database cannot pause yet (migration 0028)");
});
