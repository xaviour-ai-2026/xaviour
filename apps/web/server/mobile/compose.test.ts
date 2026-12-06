/**
 * Safety tests for the mobile composer: people resolve only to addresses Xaviour already holds; the shaped text
 * comes from the existing shaper (or the prepared reply); send is bound to the exact reviewed content (hash),
 * gated by the operator switch, idempotent per key, refuses the same email twice, and an unknown provider outcome
 * is reported once and never retried from the server.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { publicId } from "./situations";
import { MobileActionError } from "./situationActions";
import { addressBook, composeMobile, composeRequestOf, contentHashOf, mobileSendsEnabled, sendMobile, sendRequestOf, _resetMobileComposeForTests, type ComposeDeps, type MobileComposeContext } from "./compose";
import { decision, snapshot, waiting } from "./situationsFixtures";

process.env.XAVIOUR_STATE = "json";
const alice: AuthenticatedUser = { tenantId: "t-c-a", userId: "u-c-a", sessionId: "s" };
const idKey = "t-c-a:u-c-a";
const ctx = { account: { id: "acc-1", email: "me@example.com" } } as unknown as GoogleAccountContext;

const snap = snapshot({
  decisions: [decision("d-1", { sourceRef: { providerMessageId: "M1", providerConversationId: "T1", sender: "cedar@dental.example", receivedAt: new Date().toISOString() } })],
  waiting: [waiting("w-1", { sourceRef: { providerMessageId: "M2", providerConversationId: "T2", sender: "jonas@northstar.example", receivedAt: new Date().toISOString() } })],
});

function fakes(over: Partial<ComposeDeps> = {}, log: string[] = []): { deps: ComposeDeps; log: string[] } {
  let drafts = 0;
  const deps: ComposeDeps = {
    propose: (async (_u: unknown, _a: unknown, { action }: { action: { type: string; params: Record<string, unknown> } }) => { log.push(`propose:${action.type}`); return { ok: true, proposal: { id: `p-${action.type}-${++drafts}`, evidence: [] } }; }) as unknown as ComposeDeps["propose"],
    confirm: (async (_u: unknown, id: string) => { log.push(`confirm:${id}`); return { ok: true }; }) as unknown as ComposeDeps["confirm"],
    execute: (async (_u: unknown, id: string, opts: { idempotencyKey?: string }) => {
      log.push(`execute:${id}:${opts.idempotencyKey}`);
      if (id.startsWith("p-COMPOSE_DRAFT")) return { ok: true, status: "executed", execution: { id: "ex-d", googleResourceRef: { draftId: "D1", threadId: "T9" } } };
      return { ok: true, status: "executed", execution: { id: "ex-s", completedAt: "2026-10-08T00:00:00.000Z", googleResourceRef: { messageId: "SENT1", threadId: "T9" } } };
    }) as unknown as ComposeDeps["execute"],
    getDraft: (async () => { log.push("getDraft"); return log.filter((l) => l.startsWith("execute:p-SEND")).length ? null : { draftId: "D1", messageId: "REV1", threadId: "T9", to: ["marta@acme.example"], cc: [], subject: "s", snippet: "" }; }) as unknown as ComposeDeps["getDraft"],
    saveReplyDraft: (async () => { log.push("saveReplyDraft"); return { ok: true, proposalId: "p-r", executionId: "ex-r", draftId: "D1", threadId: "T2", to: ["jonas@northstar.example"] }; }) as unknown as ComposeDeps["saveReplyDraft"],
    shape: async ({ intent, recipientNames }) => ({ subject: `About: ${intent.slice(0, 20)}`, body: `Hi ${recipientNames[0] ?? "there"},\n\n${intent}`, source: "structured" }),
    preparedReply: async () => "Prepared reply text.",
    sendNudge: () => { log.push("sendNudge"); },
    fetchThreadHeaders: (async (_c: unknown, threadId: string) => {
      log.push(`headers:${threadId}`);
      // T2: the user's own nudge is the anchor (sender = me), so the reply goes to the person they wrote to.
      if (threadId === "T2") return [{ id: "M2", from: { name: "Me", email: "me@example.com" }, to: ["jonas@northstar.example"], cc: [], subject: "Proposal", messageIdHeader: "<m2>" }, { id: "M0", from: { name: "Jonas", email: "jonas@northstar.example" }, to: ["me@example.com"], cc: [], subject: "Proposal", messageIdHeader: "<m0>" }];
      return [{ id: "M1", from: { name: "Cedar", email: "cedar@dental.example" }, to: ["me@example.com"], cc: [], subject: "Appt", messageIdHeader: "<m1>" }];
    }) as unknown as ComposeDeps["fetchThreadHeaders"],
    now: () => 1_000_000,
    ...over,
  };
  return { deps, log };
}
const context = (sendsEnabled = true, c: GoogleAccountContext | null = ctx): MobileComposeContext => ({ user: alice, ctx: c, idKey, snapshot: async () => snap, sendsEnabled });
const rejects = (p: Promise<unknown>, status: number, code: string) => assert.rejects(p, (e: unknown) => e instanceof MobileActionError && e.status === status && e.code === code);

describe("mobile compose", () => {
  beforeEach(() => _resetMobileComposeForTests());

  it("sends open with the web composer's switch or the phone's own", () => {
    assert.equal(mobileSendsEnabled({}), false);
    assert.equal(mobileSendsEnabled({ XAVIOUR_VNEXT_SENDS_ENABLED: "true" }), true);
    assert.equal(mobileSendsEnabled({ XAVIOUR_MOBILE_SENDS_ENABLED: "true" }), true);
    assert.equal(mobileSendsEnabled({ XAVIOUR_VNEXT_SENDS_ENABLED: "false" }), false);
  });

  it("validates the compose and send bodies", () => {
    assert.equal(composeRequestOf({}), null, "nothing to write from");
    assert.equal(composeRequestOf({ instruction: "hi", recipients: [{ address: "not-an-address" }] }), null);
    assert.ok(composeRequestOf({ instruction: "hi", recipients: [{ name: "Marta" }, { address: "Marta@Acme.example" }] }));
    assert.equal(composeRequestOf({ instruction: "hi", recipients: [{ name: "Marta" }] })!.recipients.length, 1);
    assert.equal(sendRequestOf({ idempotencyKey: "short", to: ["a@b.cc"], subject: "s", body: "b", confirmedHash: "x" }), null);
    const h = contentHashOf(["a@b.cc"], "s", "b");
    assert.ok(sendRequestOf({ idempotencyKey: "abcdefgh-1", to: ["A@b.cc"], subject: "s", body: "b", confirmedHash: h }));
  });

  it("knows people only by the addresses in the user's own snapshot, never its own", async () => {
    const own = addressBook(snapshot({ waiting: [waiting("w-9", { sourceRef: { providerMessageId: "M9", providerConversationId: "T9", sender: "me@example.com", receivedAt: new Date().toISOString() } })] }), "me@example.com");
    assert.equal(own.get("jonas weber"), undefined, "a Waiting item built from my own message does not make me the person's address");
    const book = addressBook(snap);
    assert.equal(book.get("cedar dental"), "cedar@dental.example");
    assert.equal(book.get("jonas weber"), "jonas@northstar.example");
    const { deps } = fakes();
    const out = await composeMobile(context(), { instruction: "tell her Thursday works", recipients: [{ name: "Cedar Dental" }, { name: "Nobody Known" }, { address: "marta@acme.example" }], situationId: null }, deps);
    assert.deepEqual(out.to.map((r) => r.address), ["cedar@dental.example", null, "marta@acme.example"]);
    assert.equal(out.contentHash, null, "an unresolved person leaves nothing to confirm yet");
    assert.equal(out.source, "structured");
    assert.ok(out.body.startsWith("Hi Cedar Dental"));
  });

  it("a Situation reply uses the prepared draft and the thread, and a follow-up derives the person", async () => {
    const { deps } = fakes();
    const t = publicId(idKey, "t", "d-1"), w = publicId(idKey, "w", "w-1");
    const reply = await composeMobile(context(), { instruction: "", recipients: [], situationId: t }, deps);
    assert.equal(reply.source, "prepared");
    assert.equal(reply.body, "Prepared reply text.");
    assert.deepEqual(reply.replyTo, { threadId: "T1", messageId: "M1" });
    assert.equal(reply.to[0]?.address, "cedar@dental.example");
    assert.ok(reply.contentHash);
    const nudge = await composeMobile(context(), { instruction: "", recipients: [], situationId: w }, deps);
    assert.deepEqual(nudge.replyTo, { threadId: "T2", messageId: "M2" });
    assert.ok(nudge.subject.startsWith("Re: "));
    assert.equal(nudge.to[0]?.name, "Jonas Weber");
    assert.equal(nudge.to[0]?.address, "jonas@northstar.example", "derived from the thread by the engine's own rule, even when the anchor is my own message");
  });

  it("send is bound to the confirmed content and gated by the operator switch", async () => {
    const { deps } = fakes();
    const to = ["marta@acme.example"], subject = "Thursday", body = "Thursday at 3 works.";
    const good = contentHashOf(to, subject, body);
    await rejects(sendMobile(context(), { idempotencyKey: "key-00000001", to, subject, body: body + " edited", confirmedHash: good, replyTo: null, situationId: null }, deps), 409, "stale_content");
    await rejects(sendMobile(context(false), { idempotencyKey: "key-00000001", to, subject, body, confirmedHash: good, replyTo: null, situationId: null }, deps), 409, "sends_disabled");
    await rejects(sendMobile(context(true, null), { idempotencyKey: "key-00000001", to, subject, body, confirmedHash: good, replyTo: null, situationId: null }, deps), 409, "reconnect_required");
  });

  it("sends once through the engine: draft → confirmation → SEND_EMAIL → receipt; replays and duplicates never send again", async () => {
    const { deps, log } = fakes();
    const to = ["marta@acme.example"], subject = "Thursday", body = "Thursday at 3 works.";
    const r = { idempotencyKey: "key-00000002", to, subject, body, confirmedHash: contentHashOf(to, subject, body), replyTo: null, situationId: null };
    const first = await sendMobile(context(), r, deps);
    assert.equal(first.status, 200);
    assert.ok(first.status === 200 && first.result.verified, "sent id present and the draft is gone");
    assert.deepEqual(log.filter((l) => l.startsWith("propose")), ["propose:COMPOSE_DRAFT", "propose:SEND_EMAIL"]);
    assert.ok(log.some((l) => l.startsWith("confirm:p-SEND_EMAIL")), "explicit confirmation record before execute");
    const sends = () => log.filter((l) => l.startsWith("execute:p-SEND")).length;
    assert.equal(sends(), 1);
    const again = await sendMobile(context(), r, deps);
    assert.equal(again, first, "same key → the first answer, nothing runs");
    assert.equal(sends(), 1);
    await rejects(sendMobile(context(), { ...r, idempotencyKey: "key-00000003" }, deps), 409, "already_sent");
    await rejects(sendMobile(context(), { ...r, subject: "Other", confirmedHash: contentHashOf(to, "Other", body) }, deps), 409, "key_reused");
    assert.equal(sends(), 1, "neither path reached the provider");
  });

  it("an unknown provider outcome is reported as unknown and never retried", async () => {
    let calls = 0;
    const { deps, log } = fakes({
      execute: (async (_u: unknown, id: string) => {
        if (id.startsWith("p-COMPOSE_DRAFT")) return { ok: true, status: "executed", execution: { id: "ex-d", googleResourceRef: { draftId: "D1", threadId: "T9" } } };
        calls++;
        return { ok: false, status: "needs_reconcile", reason: "Gmail did not answer." };
      }) as unknown as ComposeDeps["execute"],
    });
    const to = ["marta@acme.example"], subject = "Thursday", body = "Thursday at 3 works.";
    const r = { idempotencyKey: "key-00000004", to, subject, body, confirmedHash: contentHashOf(to, subject, body), replyTo: null, situationId: null };
    const out = await sendMobile(context(), r, deps);
    assert.equal(out.status, 202);
    const replayed = await sendMobile(context(), r, deps);
    assert.equal(replayed.status, 202);
    await rejects(sendMobile(context(), { ...r, idempotencyKey: "key-00000005" }, deps), 409, "already_sent");
    assert.equal(calls, 1, "the provider was called exactly once");
    assert.ok(!log.includes("sendNudge"));
  });

  it("a reply goes through saveReplyDraft and the thread's recipient must be the confirmed one", async () => {
    const { deps, log } = fakes();
    const w = publicId(idKey, "w", "w-1");
    const to = ["jonas@northstar.example"], subject = "Re: Proposal", body = "Any update?";
    await rejects(sendMobile(context(), { idempotencyKey: "key-00000006", to: ["someone@else.example"], subject, body, confirmedHash: contentHashOf(["someone@else.example"], subject, body), replyTo: { threadId: "T2", messageId: "M2" }, situationId: w }, deps), 409, "recipient_mismatch");
    const { deps: deps2, log: log2 } = fakes({ getDraft: (async () => ({ draftId: "D1", messageId: "REV1", threadId: "T2", to: ["jonas@northstar.example"], cc: [], subject, snippet: "" })) as unknown as ComposeDeps["getDraft"] });
    const out = await sendMobile(context(), { idempotencyKey: "key-00000007", to, subject, body, confirmedHash: contentHashOf(to, subject, body), replyTo: { threadId: "T2", messageId: "M2" }, situationId: w }, deps2);
    assert.equal(out.status, 200);
    assert.ok(log2.includes("saveReplyDraft") && !log2.includes("propose:COMPOSE_DRAFT"), "a reply is a CREATE_DRAFT in the thread, never a new mail");
    assert.ok(log2.includes("sendNudge"), "Waiting learns the nudge went out");
    assert.ok(!log.includes("propose:SEND_EMAIL"), "the mismatch stopped before SEND_EMAIL");
  });
});
