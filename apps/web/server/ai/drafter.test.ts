/**
 * Drafting MVP tests — pure assembler + drafter discipline with a stub provider.
 * No Bedrock, no Gmail, no disk. Run: pnpm test:draft
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedMessage } from "../types";
import { Pseudonymizer } from "../pseudo/pseudonymizer";
import { assembleDraftContext, pickSentExamples, sketchStyle, stripQuoted, DRAFT_LIMITS, rankSentCandidates, sentPoolIsWeak} from "./draftContext";
import { draftReply, DRAFT_LIMITS as CALL_LIMITS, DRAFT_SYSTEM_PROMPT } from "./drafter";
import { TransientProviderError, type AdjudicationProvider, type ProviderResult } from "./adjudicator";

let n = 0;
const msg = (p: Partial<NormalizedMessage> & { from: NormalizedMessage["from"]; bodyText: string }): NormalizedMessage => ({
  id: p.id ?? `m${++n}`, threadId: p.threadId ?? `t${n}`, to: p.to ?? ["me@example.com"], subject: p.subject ?? "Re: project", snippet: "", receivedAt: p.receivedAt ?? `2026-08-1${Math.min(9, n)}T10:00:00Z`,
  labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: p.isSentByMe ?? false, ...p,
});
const caroline = { name: "Caroline Quinn", email: "caroline@example.com" };
const me = { name: "Alexander Hartley", email: "me@example.com" };

test("stripQuoted removes quoted history and signatures", () => {
  assert.equal(stripQuoted("Sure, Friday works.\n\nOn Mon, 18 Aug 2026, Caroline wrote:\n> can you do Friday?"), "Sure, Friday works.");
  assert.equal(stripQuoted("Done.\nSent from my iPhone"), "Done.");
});

test("Sent examples rank same person > same organisation > similar subject, exclude same-thread and tiny replies", () => {
  const target = msg({ from: caroline, subject: "Invoice for July works", bodyText: "Can you confirm the invoice total?", threadId: "T" });
  const mine = [
    msg({ from: me, isSentByMe: true, to: ["caroline@example.com"], subject: "Re: Invoice for July works", bodyText: "Hi Caroline, confirming the July total is as per the sheet. Thanks, Alexander", threadId: "T" }), // same thread → excluded
    msg({ from: me, isSentByMe: true, to: ["caroline@example.com"], subject: "Re: June sheet", bodyText: "Hi Caroline, the June sheet is attached, let me know if anything looks off. Thanks, Alexander" }),
    msg({ from: me, isSentByMe: true, to: ["paul@example.com"], subject: "Re: site access", bodyText: "Hi Paul, yes that works for Tuesday morning, I'll be on site by nine. Thanks, Alexander" }),
    msg({ from: me, isSentByMe: true, to: ["x@other.com"], subject: "Invoice query", bodyText: "Hi, the invoice total includes the extra day we discussed; happy to break it down. Best, Alexander" }),
    msg({ from: me, isSentByMe: true, to: ["y@other.com"], subject: "ok", bodyText: "ok thanks" }), // too short
    msg({ from: me, isSentByMe: true, to: ["z@other.com"], subject: "Something else", bodyText: "Hi, unrelated note here about a completely different thing for the record. Cheers" }),
  ];
  const picked = pickSentExamples(target, mine);
  assert.equal(picked.length, DRAFT_LIMITS.sentExamples);
  assert.equal(picked[0]!.why, "reply to the same person");
  assert.equal(picked[1]!.why, "reply to the same organisation");
  assert.equal(picked[2]!.why, "same kind of situation (payment)"); // XAV-11: situation outranks bare subject words
  assert.ok(!picked.some((p) => p.msg.threadId === "T"));
});

test("style sketch is lightweight and reads greeting/sign-off/length from the examples", () => {
  const s = sketchStyle(["Hi Caroline,\n\nThe June sheet is attached.\n\nThanks,\nAlexander", "Hi Paul,\n\nYes that works for Tuesday.\n\nThanks,\nAlexander"]);
  assert.equal(s.length, "concise");
  assert.match(s.greeting ?? "", /^hi /i);
  assert.equal(s.signoff, "thanks");
  assert.deepEqual(sketchStyle([]), { length: "mixed", warmth: "mixed", greeting: null, signoff: null, register: "plain" });
});

test("assembler scrubs names/emails/digit runs, bounds the payload, and never includes unrelated mail", () => {
  const pseudo = new Pseudonymizer();
  const target = msg({ from: caroline, threadId: "T", subject: "Invoice 2026-07", bodyText: "Hi Alexander, can you confirm invoice 5550101 for €1,250? Call me on 0870000000. Caroline" });
  const earlier = msg({ from: me, isSentByMe: true, threadId: "T", to: ["caroline@example.com"], subject: "Re: Invoice 2026-07", bodyText: "Hi Caroline, will check and revert. Thanks, Alexander", receivedAt: "2026-08-10T10:00:00Z" });
  const unrelated = msg({ from: { name: "Bank", email: "no-reply@bank.example" }, subject: "Statement", bodyText: "Your statement is ready. Account 99887766." });
  const big = msg({ from: me, isSentByMe: true, to: ["caroline@example.com"], subject: "Re: long", bodyText: "Hi Caroline, " + "x".repeat(5000) });
  const { context, trace } = assembleDraftContext({ target, messages: [earlier, target, unrelated, big], index: [], waiting: [], pseudo, myEmail: me.email });
  const payload = JSON.stringify(context);
  assert.ok(!payload.includes("caroline@example.com") && !payload.includes("Caroline Quinn"), "email/name scrubbed");
  assert.ok(!payload.includes("5550101") && !payload.includes("0870000000"), "digit runs scrubbed");
  assert.ok(!payload.includes("99887766") && !payload.includes("Statement"), "unrelated mail never enters the context");
  assert.equal(context.myEarlierReplies.length, 1);
  assert.ok(context.sentExamples.every((e) => e.body.length <= DRAFT_LIMITS.sentExampleChars + 1));
  assert.ok(trace.payloadChars <= DRAFT_LIMITS.maxPayloadChars);
  assert.equal(context.counterpart, pseudo.tokenFor(caroline));
});

// ── drafter discipline with a scripted provider ─────────────────────────────
function stub(script: Array<(() => ProviderResult) | Error>): AdjudicationProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    modelId: "stub", calls,
    async judge() { throw new Error("not used"); },
    async complete(system, user) {
      calls.push(user);
      // Fixed rules + exactly one allow-listed reply-language line (language Phase 1).
      assert.ok(system.startsWith(DRAFT_SYSTEM_PROMPT));
      assert.match(system.slice(DRAFT_SYSTEM_PROMPT.length), /^\nLANGUAGE: Write the reply \(subject and body\) in (English|Spanish) — /);
      const next = script.shift();
      if (!next) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      return next();
    },
  };
}
const ctx = () => {
  const pseudo = new Pseudonymizer();
  const target = msg({ from: caroline, threadId: "T", bodyText: "Can you do Friday?" });
  const { context } = assembleDraftContext({ target, messages: [target], index: [], waiting: [], pseudo, myEmail: me.email });
  return { context, pseudo };
};
const ok = (body: string): ProviderResult => ({ text: JSON.stringify({ subject: null, body, intent: "Confirm Friday." }), usage: { inputTokens: 900, outputTokens: 80 }, modelId: "stub" });
const noRecord = () => undefined;

test("happy path: one call, JSON validated, PERSON tokens re-identified, usage and cost reported", async () => {
  const { context, pseudo } = ctx();
  const p = stub([() => ok("Hi PERSON_1,\n\nFriday works for me.\n\nThanks,\nAlexander")]);
  const r = await draftReply({ context }, p, pseudo, { messageId: "m", record: noRecord });
  assert.equal(r.outcome, "ok"); assert.equal(r.calls, 1);
  assert.equal(r.draft?.body, "Hi Caroline,\n\nFriday works for me.\n\nThanks,\nAlexander");
  assert.equal(r.usage.inputTokens, 900); assert.ok(r.costUsd > 0);
  assert.ok(p.calls[0]!.includes('"task":"draft_reply"'));
});

test("revision sends the current draft + instruction and never loops", async () => {
  const { context, pseudo } = ctx();
  const p = stub([() => ok("Hi PERSON_1, Friday is fine. Thanks")]);
  const r = await draftReply({ context, revise: { currentBody: "Hi Caroline, Friday works for me. Thanks, Alexander", instruction: "Make it shorter" } }, p, pseudo, { messageId: "m", record: noRecord });
  assert.equal(r.outcome, "ok");
  assert.ok(p.calls[0]!.includes('"task":"revise_reply"') && p.calls[0]!.includes("Make it shorter"));
  assert.equal(p.calls.length, 1);
});

test("malformed output is a final failure (no retry); transient error gets exactly one retry; call cap holds", async () => {
  const { context, pseudo } = ctx();
  const bad = stub([() => ({ text: "Sure! Here is your reply: Hi Caroline…", usage: { inputTokens: 10, outputTokens: 10 }, modelId: "stub" })]);
  assert.equal((await draftReply({ context }, bad, pseudo, { messageId: "m", record: noRecord })).outcome, "malformed");
  assert.equal(bad.calls.length, 1);
  const flaky = stub([new TransientProviderError("429"), () => ok("Hi PERSON_1, ok.")]);
  const r = await draftReply({ context }, flaky, pseudo, { messageId: "m", record: noRecord });
  assert.equal(r.outcome, "retried_ok"); assert.equal(flaky.calls.length, 2);
  const dead = stub([new TransientProviderError("503"), new TransientProviderError("503"), () => ok("never")]);
  const r2 = await draftReply({ context }, dead, pseudo, { messageId: "m", record: noRecord });
  assert.notEqual(r2.outcome, "ok"); assert.equal(dead.calls.length, 2, "≤ 1 + 1 retry, never a third call");
});

test("budget gate: a cost ceiling below one call refuses before calling the model", async () => {
  const { context, pseudo } = ctx();
  const p = stub([() => ok("should not be called")]);
  const r = await draftReply({ context }, p, pseudo, { messageId: "m", record: noRecord, limits: { maxCostUsdPerRun: 0.000001 } });
  assert.equal(r.outcome, "budget"); assert.equal(p.calls.length, 0);
  assert.equal(CALL_LIMITS.maxCallsPerRun, 2);
});

test("provider without a completion seam → unavailable, zero calls", async () => {
  const { context, pseudo } = ctx();
  const p: AdjudicationProvider = { modelId: "rules", async judge() { throw new Error("x"); } };
  const r = await draftReply({ context }, p, pseudo, { messageId: "m", record: noRecord });
  assert.equal(r.outcome, "unavailable"); assert.equal(r.calls, 0);
});

// ── cache invalidation: a newer message in the thread drops an AI draft, keeps a hand edit ──
test("cache fingerprint: AI draft is dropped when the thread gains a message; a hand-edited draft is kept", async () => {
  const drafts = await import("../pipeline/drafts");
  let threadIds = ["x1"];
  drafts._setThreadSourceForTests(() => ({ snapshot: { decisions: [{ decisionId: "d-x", sourceRef: { providerConversationId: "TX" } }] }, messages: [], index: threadIds.map((id) => ({ id, threadId: "TX" })) }));
  try {
    drafts.editDraft("d-x", "my own words"); // origin edited, fingerprint = [x1]
    threadIds = ["x1", "x2"]; // a reply arrives
    assert.equal(drafts.getCachedDraft("d-x")?.body, "my own words", "hand edit survives a thread change");
    (drafts.getCachedDraft("d-x") as { origin: string }).origin = "ai"; // pretend it was an AI draft
    threadIds = ["x1", "x2", "x3"];
    assert.equal(drafts.getCachedDraft("d-x"), undefined, "AI draft invalidated by a newer message");
  } finally {
    drafts._setThreadSourceForTests(null);
  }
});

test("XAV-11 ranking: person > organisation > same situation > recency, regardless of which is newer", () => {
  const target = msg({ from: caroline, subject: "Can we move Friday's meeting?", bodyText: "Could you do Thursday instead? Let me know what time suits.", threadId: "T", receivedAt: "2026-08-19T10:00:00Z" });
  const mine = [
    msg({ from: me, isSentByMe: true, to: ["z@other.com"], subject: "Newest unrelated", bodyText: "Hi, attaching the notes from today for the record as promised, shout if anything is missing.", receivedAt: "2026-08-19T09:00:00Z" }),
    msg({ from: me, isSentByMe: true, to: ["q@other.com"], subject: "Re: catch-up", bodyText: "Hi Q, Thursday afternoon works for me, shall we say 3pm? Happy to reschedule if that doesn't suit.", receivedAt: "2026-07-01T09:00:00Z" }), // same situation, older
    msg({ from: me, isSentByMe: true, to: ["paul@example.com"], subject: "Re: site access", bodyText: "Hi Paul, yes that works for Tuesday morning, I'll be on site by nine. Thanks, Alexander", receivedAt: "2026-06-01T09:00:00Z" }), // same org, oldest
    msg({ from: me, isSentByMe: true, to: ["caroline@example.com"], subject: "Re: June sheet", bodyText: "Hi Caroline, the June sheet is attached, let me know if anything looks off. Thanks, Alexander", receivedAt: "2026-05-01T09:00:00Z" }), // same person, older still
  ];
  const picked = pickSentExamples(target, mine);
  assert.deepEqual(picked.map((p) => p.why), ["reply to the same person", "reply to the same organisation", "same kind of situation (scheduling)"]);
});

// ── Sent-pool widening (drafting calibration 2026-08-20) ──
test("rankSentCandidates: same person > same org > subject/situation; recipient inferred from the thread's inbound sender; pure recency never fetched", () => {
  const im = (p: { id: string; threadId: string; fromEmail?: string; subject?: string; receivedAt: string; sentByMe?: boolean }) => ({ id: p.id, threadId: p.threadId, fromName: "", fromEmail: p.fromEmail ?? "", subject: p.subject ?? "Hello", receivedAt: p.receivedAt, inInbox: true, unread: false, sentByMe: !!p.sentByMe, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [], category: p.sentByMe ? "sent" as const : "human" as const });
  const target = { id: "in1", threadId: "t-new", from: { name: "Northgate Billing", email: "billing@northgatehospital.example" }, to: ["me@x.ie"], subject: "Invoice query", snippet: "", bodyText: "Could you confirm the invoice payment?", receivedAt: "2026-08-19T09:00:00Z", labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false };
  const index = [
    im({ id: "in-old", threadId: "t-old", fromEmail: "billing@northgatehospital.example", receivedAt: "2025-09-01T09:00:00Z" }),
    im({ id: "sent-person", threadId: "t-old", sentByMe: true, subject: "Re: Complaint", receivedAt: "2025-09-05T09:00:00Z" }),
    im({ id: "in-org", threadId: "t-org", fromEmail: "appointments@northgatehospital.example", receivedAt: "2026-01-01T09:00:00Z" }),
    im({ id: "sent-org", threadId: "t-org", sentByMe: true, subject: "Re: Appointment", receivedAt: "2026-01-02T09:00:00Z" }),
    im({ id: "in-x", threadId: "t-x", fromEmail: "amy@outlook.com", receivedAt: "2026-08-10T09:00:00Z" }),
    im({ id: "sent-subj", threadId: "t-x", sentByMe: true, subject: "Invoice payment sorted", receivedAt: "2026-08-11T09:00:00Z" }),
    im({ id: "sent-recent", threadId: "t-y", sentByMe: true, subject: "Weekend plans", receivedAt: "2026-08-18T09:00:00Z" }),
  ];
  const got = rankSentCandidates(target, index, new Set());
  assert.deepEqual(got.map((x) => x.id), ["sent-person", "sent-org", "sent-subj"]); // recency-only sent-recent filtered out
  assert.match(got[0]!.why, /same person/);
  assert.match(got[1]!.why, /same organisation/);
  assert.ok(!got.some((x) => x.id === "sent-recent"));
});

test("sentPoolIsWeak: weak without a same-person/same-org example; strong once one exists", () => {
  assert.equal(sentPoolIsWeak([]), true);
  assert.equal(sentPoolIsWeak([{ score: 45 }]), true);  // situation+topic only
  assert.equal(sentPoolIsWeak([{ score: 62 }]), false); // same organisation
});

// Release 110: a draft was once written from the other party's side. The prompt now says, in words, whose side ME is on.
test("the system prompt fixes the writer's side: ME is the mailbox owner, never the counterpart", () => {
  assert.match(DRAFT_SYSTEM_PROMPT, /You are ME, the owner of this mailbox, and nobody else/);
  assert.match(DRAFT_SYSTEM_PROMPT, /Never write as the counterpart/);
  assert.match(DRAFT_SYSTEM_PROMPT, /the reply goes from ME to the counterpart/);
});
