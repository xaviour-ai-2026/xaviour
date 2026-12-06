/**
 * Release 102 (17 Nov 2026): the server half of the five live-use fixes.
 *   - The warm system keeps serving after the owner's own journal write (data.ts ownWriteOnly), so a Done no longer
 *     costs an 11-12 s rebuild under the lock.
 *   - The Brief's Gmail reads run outside the lock (briefOutside.ts): the email by the card's id ("latest"), a person's
 *     12-month threads (address checked before it reaches a Gmail search), sender names in two phases.
 *   - Approve and send: a reply draft returns the review it can be sent by, and composeSend.confirmSend sends a reply
 *     draft only where reply sends are on.
 * Every name and address is invented; Gmail, the engine and the database are scripted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyDraft } from "../../../apps/web/server/vnext/briefActions.ts";
import { outsideLock } from "../../../apps/web/server/vnext/briefOutside.ts";
import { confirmSend, contentHashOf, repliedFromXaviour } from "../../../apps/web/server/vnext/composeSend.ts";
import { ownWriteOnly } from "../../../apps/web/server/vnext/data.ts";
import { runTurn } from "../../src/orchestrator.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
const fp = (o: Record<string, unknown>) => JSON.stringify({ events: "10:10:55", deleted: 0, actions: 3, readings: "4:9", evidence: "2:7", sources: "a", sends: null, live: 0, identities: "1:2", accounts: "a", send_states: null, ...o });
const world = () => { const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return sys; };

test("a Done keeps the warm system: only the journal (or the island) moved, nothing else", () => {
  assert.equal(ownWriteOnly(fp({}), fp({ actions: 4 })), true, "the request's own decision");
  assert.equal(ownWriteOnly(fp({}), fp({ actions: 4, live: 1 })), true, "and an island ✕");
  assert.equal(ownWriteOnly(fp({}), fp({ actions: 4, events: "11:11:66" })), false, "new mail meanwhile: rebuild");
  assert.equal(ownWriteOnly(fp({}), fp({ readings: "5:1" })), false, "a reading rewritten: rebuild");
  assert.equal(ownWriteOnly(fp({}), "not json"), false);
  assert.equal(ownWriteOnly(fp({}), fp({})), true);
});

test("the email by the card's id ('latest') is the newest message from someone else; Gmail is read after the lock", async () => {
  const sys = world(), loaded = { sys, session: sys.session } as never;
  const sit = sys.store.all(sys.session).find((s) => sys.correlator.eventsOf(s.id).some((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)))!;
  const newest = sys.correlator.eventsOf(sit.id).filter((e) => e.source === "gmail" && !sys.graph.isSelf(e.meta.author)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1)!;
  const seen: { objectId: string; handle: string }[] = [];
  const deps = { load: async () => loaded, readSource: async (_u: unknown, ref: { objectId: string; handle: string }) => { seen.push(ref); return { status: 200, body: { handle: ref.handle } }; } };
  const r = await outsideLock(USER, "GET", new URL(`http://x/api/vnext/situations/${sit.id}/source/latest`), undefined, deps as never, true);
  assert.equal(r?.status, 200);
  assert.deepEqual(seen.map((x) => [x.objectId, x.handle]), [[newest.providerRef.objectId, `ev:${newest.id}`]]);
  const bad = await outsideLock(USER, "GET", new URL(`http://x/api/vnext/situations/${sit.id}/source/evil`), undefined, deps as never, true);
  assert.equal(bad, null, "anything else is not this route");
  assert.equal((await outsideLock(USER, "GET", new URL("http://x/api/vnext/situations/sit-999999/source/latest"), undefined, deps as never, true))?.status, 404);
});

test("People threads: only a plain address reaches the Gmail search, and only on the Brief page", async () => {
  const sys = world(), asked: string[] = [];
  const deps = { load: async () => ({ sys, session: sys.session }), personThreads: async (_u: unknown, acc: string, a: string) => { asked.push(`${acc}|${a}`); return { status: 200, body: { threads: [] } }; } };
  const at = (a: string, page = true) => outsideLock(USER, "POST", new URL("http://x/api/vnext/people/threads"), { address: a }, deps as never, page);
  for (const evil of ["a b@x.example", "x@y.example OR from:boss@corp.example", "{from:a@b.co}", "a(b)@x.example", "a:b@x.example", "x@y.example}", "nobody", ""]) assert.equal((await at(evil))?.status, 400, evil);
  assert.equal((await outsideLock(USER, "GET", new URL("http://x/api/vnext/people/threads?address=marta@caldera-bank.example"), undefined, deps as never, true))?.status, 405, "never in a URL");
  assert.equal((await at("Marta@Caldera-Bank.example"))?.status, 200);
  assert.deepEqual(asked, [`${sys.accounts[0]!.accountId}|marta@caldera-bank.example`]);
  assert.equal(await at("marta@caldera-bank.example", false), null, "off the Brief page the route does not exist (the caller answers 404)");
});

test("Approve and send: the reply draft returns its review; a reply draft is sent only where reply sends are on", async () => {
  const sys = world();
  const deps = {
    propose: async () => ({ ok: true, proposal: { id: "p-reply" } }),
    execute: async () => ({ ok: true, execution: { googleResourceRef: { draftId: "r-d1", messageId: "m-1", threadId: "t-1" } } }),
  } as never;
  const sit = sys.store.all(sys.session).find((s) => { runTurn(sys, s.id, "test:prepare", { prepare: true }); return sys.proposals.latest(s.id)?.status === "presented"; })!;
  const p = sys.proposals.latest(sit.id)!;
  const r = await replyDraft(USER, sys, sit.id, { body: "Hi,\n\nFrankfurt.\n\nSam", proposalId: p.id }, deps);
  const review = (r.body as { review: { draftProposalId: string; draftId: string; revision: string; threadId: string; contentHash: string } }).review;
  assert.deepEqual([review.draftProposalId, review.draftId, review.revision, review.threadId], ["p-reply", "r-d1", "m-1", "t-1"]);
  const again = (await replyDraft(USER, sys, sit.id, { body: "Hi,\n\nFrankfurt.\n\nSam", proposalId: p.id }, deps)).body as { already?: boolean; review: unknown };
  assert.deepEqual([again.already, again.review], [true, review], "a second tap saves nothing new and gets the same review back");
  // The send: a CREATE_DRAFT (reply) proposal is refused unless reply sends are on for this user.
  const bodySha = "b".repeat(64), to = ["marta@caldera-bank.example"];
  const sends: string[] = [];
  const sendDeps = {
    getProposal: async () => ({ actionType: "CREATE_DRAFT", origin: "user", params: { to, subject: "", inReplyToMessageId: "msg-answered" }, evidence: [{ bodySha256: bodySha }], googleAccountId: "acc" }),
    listExecutionsForProposal: async () => [{ state: "SUCCEEDED", googleResourceRef: { draftId: "r-d1", messageId: "m-1", threadId: "t-1" } }],
    accountContext: async () => ({ account: { id: "acc" } }),
    propose: async (_u: unknown, _a: string, x: { action: { type: string; params: { threadId: string } } }) => { sends.push(`${x.action.type}:${x.action.params.threadId}`); return { ok: true, proposal: { id: "send-1" } }; },
    confirm: async () => ({ ok: true }),
    execute: async () => ({ ok: true, status: "executed", execution: { id: "e1", googleResourceRef: { messageId: "sent-1", threadId: "t-1" }, completedAt: "2026-11-17T20:00:00Z" } }),
    getDraft: async () => null,
    now: () => 0,
  } as never;
  const req = { draftProposalId: "p-reply", draftId: "r-d1", revision: "m-1", contentHash: contentHashOf(to, "", bodySha) };
  assert.deepEqual(((await confirmSend(USER, req, true, sendDeps)).body as { reasons: string[] }).reasons, ["SENDS_DISABLED"], "replies off: nothing proposed");
  assert.equal(sends.length, 0);
  const ok = await confirmSend(USER, req, true, sendDeps, true);
  assert.equal(ok.status, 200);
  assert.deepEqual(sends, ["SEND_EMAIL:t-1"], "sent in the reply's own thread");
  assert.equal(repliedFromXaviour(USER, "msg-answered", 0), true, "that message now counts as answered from Xaviour");
  assert.equal(repliedFromXaviour({ tenantId: "t-syn", userId: "someone-else" } as never, "msg-answered", 0), false, "for this user only");
  assert.equal((await confirmSend(USER, { ...req, contentHash: "c".repeat(64) }, true, sendDeps, true)).status, 409, "other content than reviewed: refused");
});
