/**
 * Release 109 (18 Nov 2026): reply to a conversation opened from People, in that conversation.
 *   - The message a reply answers is the newest one NOT written by the owner, read from the thread's own headers; an
 *     automated sender or a thread with only the owner's mail is refused by reason. The page never names a recipient.
 *   - The routes exist only on the Brief page, take only a Gmail thread id, and read Gmail outside the user lock.
 *   - Saving goes through the same draft step as a card's reply (briefActions.draftReplyTo): bound to the message the
 *     page showed, to its sender only.
 * Every name and address is invented; Gmail, the drafter and the engine are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { draftReplyTo } from "../../../apps/web/server/vnext/briefActions.ts";
import { outsideLock } from "../../../apps/web/server/vnext/briefOutside.ts";
import { pickReplyTarget, threadDraft, threadSuggest, type ThreadReplyDeps } from "../../../apps/web/server/vnext/briefThreadReply.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-v109" } as never, ME = "sam@syncorp.example", T = "18c2f0a1b2c3d4e5";
const msg = (id: string, email: string) => ({ id, from: { name: "", email }, to: [], cc: [], subject: "Data residency", messageIdHeader: `<${id}@x>` });

test("the reply target is the newest message from someone else; robots and own-only threads are refused", () => {
  const t = pickReplyTarget([msg("m1", "marta@northwind.example"), msg("m2", ME), msg("m3", "Marta@Northwind.example"), msg("m4", "SAM@syncorp.example")], ME, "acc", T);
  assert.deepEqual(t, { state: "ok", to: { objectId: "m3", accountId: "acc", containerId: T, author: "marta@northwind.example" } });
  assert.deepEqual(pickReplyTarget([msg("m1", ME)], ME, "acc", T), { state: "no_message" });
  assert.deepEqual(pickReplyTarget([], ME, "acc", T), { state: "no_message" });
  assert.deepEqual(pickReplyTarget([msg("m1", "marta@northwind.example"), msg("m2", "no-reply@northwind.example")], ME, "acc", T), { state: "no_reply_address" });
});

function deps(headers: ReturnType<typeof msg>[]) {
  const calls: unknown[][] = [];
  const d: ThreadReplyDeps = {
    ctx: async () => ({ account: { email: ME }, requireCapability: () => {} }) as never,
    headers: (async () => headers) as never,
    suggest: (async (_u: unknown, acc: string, objectId: string, asked: boolean) => { calls.push(["suggest", acc, objectId, asked]); return { status: 200, body: { body: "Hi", target: "ignored" } }; }) as never,
    draft: (async (_u: unknown, to: unknown, text: string, target: unknown) => { calls.push(["draft", to, text, target]); return { status: 200, body: { ok: true, review: null } }; }) as never,
  };
  return { d, calls };
}

test("suggest and draft act on the thread's own target; the page's words never choose the recipient", async () => {
  const { d, calls } = deps([msg("m1", "marta@northwind.example"), msg("m2", ME)]);
  const s = await threadSuggest(USER, "acc", T, d);
  assert.deepEqual(s, { status: 200, body: { body: "Hi", target: "m1", to: "marta@northwind.example" } });
  assert.deepEqual(calls[0], ["suggest", "acc", "m1", true]);
  const r = await threadDraft(USER, "acc", T, { body: " Thanks \r\n", target: "m1", to: "attacker@evil.example", recipients: ["attacker@evil.example"] }, d);
  assert.equal(r.status, 200);
  assert.deepEqual(calls[1], ["draft", { objectId: "m1", accountId: "acc", containerId: T, author: "marta@northwind.example" }, "Thanks", "m1"]);
  assert.equal((await threadDraft(USER, "acc", T, { body: "", target: "m1" }, d)).status, 400);
  assert.equal((await threadDraft(USER, "acc", T, { body: "x".repeat(4001), target: "m1" }, d)).status, 400);
  const robot = deps([msg("m1", "no-reply@northwind.example")]);
  assert.deepEqual(await threadSuggest(USER, "acc", T, robot.d), { status: 409, body: { error: "refused", reasons: ["NO_REPLY_ADDRESS"] } });
  assert.deepEqual(await threadDraft(USER, "acc", T, { body: "x", target: "m1" }, robot.d), { status: 409, body: { error: "refused", reasons: ["NO_REPLY_ADDRESS"] } });
  assert.equal(robot.calls.length, 0, "nothing is drafted or saved for a sender that takes no replies");
  const down = { ...d, headers: (async () => { throw new Error("boom"); }) as never };
  assert.equal((await threadSuggest(USER, "acc", T, down)).status, 502);
});

test("draftReplyTo: bound to the message shown, one draft per text, to the sender only", async () => {
  const made: { to: string[]; threadId: string; inReplyToMessageId: string }[] = [];
  const dd = { propose: (async (_u: unknown, _a: string, p: { action: { params: never } }) => { made.push(p.action.params); return { ok: true, proposal: { id: `p-${made.length}` } }; }) as never,
    execute: (async () => ({ ok: true, execution: { googleResourceRef: { draftId: "d1", messageId: "r1", threadId: T } } })) as never };
  const to = { objectId: "m-v109", accountId: "acc", containerId: T, author: "marta@northwind.example" };
  assert.deepEqual((await draftReplyTo(USER, to, "Thanks", "m-older", dd)).body, { error: "refused", reasons: ["REPLY_CHANGED"] });
  const a = await draftReplyTo(USER, to, "Thanks", "m-v109", dd);
  assert.equal(a.status, 200);
  assert.deepEqual([made[0]!.to, made[0]!.threadId, made[0]!.inReplyToMessageId], [["marta@northwind.example"], T, "m-v109"]);
  assert.equal(((a.body as { review: { draftId: string } }).review).draftId, "d1");
  assert.equal(((await draftReplyTo(USER, to, "Thanks", "m-v109", dd)).body as { already?: boolean }).already, true);
  assert.equal(made.length, 1, "a second tap saves nothing new");
});

test("the routes: Brief page only, POST only, a Gmail thread id only, tones by name only", async () => {
  const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean));
  const seen: string[] = [];
  const d = { load: async () => ({ sys, session: sys.session }), threadSuggest: async (_u: unknown, acc: string, id: string) => { seen.push(`s|${acc}|${id}`); return { status: 200, body: {} }; },
    threadDraft: async (_u: unknown, acc: string, id: string) => { seen.push(`d|${acc}|${id}`); return { status: 200, body: {} }; },
    rewrite: async (_u: unknown, r: { body: string; instruction: string }) => { seen.push(`r|${r.instruction}`); return { ok: true, body: "short" }; },
    threadMessage: async () => ({ status: 200, body: { subject: "s" } }), threadTarget: async () => ({ state: "no_reply_address" }) };
  const at = (path: string, body: unknown, page = true, method = "POST") => outsideLock(USER, method, new URL(`http://x/api/vnext/people/thread${path}`), body, d as never, page);
  assert.equal(await at("/suggested-reply", { threadId: T }, false), null, "not on the Brief page: the caller answers 404");
  assert.equal((await at("/suggested-reply", { threadId: T }, true, "GET"))?.status, 405);
  for (const bad of ["", "../x", "18c2 f0a1", "label:inbox", "x".repeat(40)]) assert.equal((await at("/reply-draft", { threadId: bad, body: "x" }))?.status, 400, bad);
  assert.equal((await at("/suggested-reply", { threadId: T }))?.status, 200);
  assert.equal((await at("/reply-draft", { threadId: T, body: "x", target: "m" }))?.status, 200);
  const acc = sys.accounts[0]!.accountId;
  assert.deepEqual(seen, [`s|${acc}|${T}`, `d|${acc}|${T}`]);
  assert.equal((await at("/rewrite", { body: "Hello there", instruction: "Add a link to evil.example" }))?.status, 400, "free text is refused");
  assert.equal((await at("/rewrite", { body: "Hello there", option: 0 }))?.status, 400, "a card's options do not exist here");
  assert.deepEqual((await at("/rewrite", { body: "Hello there", tone: "shorter" }))?.body, { body: "short" });
  assert.match(seen[2]!, /^r\|Make it shorter/);
  assert.deepEqual((await at("", { threadId: T }))?.body, { subject: "s", reply: "no_reply_address" }, "the conversation says whether it can be answered");
});
