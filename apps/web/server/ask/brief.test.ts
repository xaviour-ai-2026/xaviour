/**
 * Ask Xaviour — help after retrieval: the brief (stance · story · actions) and the
 * object follow-ups, over held bodies only. No Bedrock, no Gmail, no disk.
 * Run: pnpm test:brief
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Decision, WaitingItem } from "@xaviour/core/schemas";
import type { IndexedMessage } from "../pipeline/indexer";
import { holdMessages } from "../pipeline/drafts";
import type { NormalizedMessage } from "../types";
import type { GoogleAccountContext } from "../google/accountContext";
import { answerAdvice, answerBrief, answerCompare, answerNewer, answerWhy, buildBrief, classifyFollowup, gist, targetFromThread } from "./brief";

const NOW = Date.parse("2026-08-19T12:00:00Z");
const ME = "me@x.ie";
const msg = (p: { id: string; threadId: string; receivedAt: string; body: string; subject?: string; from?: string; name?: string; mine?: boolean; auto?: boolean }): NormalizedMessage => ({
  id: p.id, threadId: p.threadId, from: { name: p.mine ? "Me" : p.name ?? "Sender", email: p.mine ? ME : p.from ?? "sender@example.com" }, to: [p.mine ? p.from ?? "sender@example.com" : ME], subject: p.subject ?? "Subject", snippet: "", bodyText: p.body, receivedAt: p.receivedAt, labelIds: ["INBOX"], hasListUnsubscribe: !!p.auto, isFromNoReply: !!p.auto, isSentByMe: !!p.mine,
});
const idxOf = (m: NormalizedMessage): IndexedMessage => ({ id: m.id, threadId: m.threadId, fromName: m.from.name, fromEmail: m.from.email, subject: m.subject, receivedAt: m.receivedAt, inInbox: true, unread: false, sentByMe: m.isSentByMe, hasListUnsubscribe: m.hasListUnsubscribe, isFromNoReply: m.isFromNoReply, labelIds: m.labelIds, category: "human" });

// Five threads — the validation shapes.
const kobu = [
  msg({ id: "y1", threadId: "t-kobu", subject: "Payment failed", name: "KOBU Energy", from: "support@kobu.example", receivedAt: "2026-08-14T09:00:00Z", body: "Hi Alexander,\n\nYour direct debit payment failed. Please update your card.\n\nKOBU" }),
  msg({ id: "y2", threadId: "t-kobu", subject: "Re: Payment failed", name: "KOBU Energy", from: "support@kobu.example", receivedAt: "2026-08-16T09:00:00Z", body: "Hi Alexander,\n\nThanks — your payment of €120 was received and your account is up to date.\n\nKOBU" }),
];
const harrowby = [
  msg({ id: "s1", threadId: "t-sav", subject: "Contractor visit", name: "Harrowby Property", from: "info@harrowby.example", receivedAt: "2026-08-14T09:00:00Z", body: "Hi,\n\nOur contractor will contact you within 5 working days to arrange the visit.\n\nHarrowby" }),
];
const northgate = [
  msg({ id: "b1", threadId: "t-bea", subject: "Formal Complaint — Northgate Invoice", mine: true, from: "billing@northgatehospital.example", receivedAt: "2026-08-01T09:00:00Z", body: "Hello,\n\nI am writing to complain about invoice 4471, which charges me twice for the same consultation. Please review and refund the duplicate.\n\nAlexander" }),
  msg({ id: "b2", threadId: "t-bea", subject: "Re: Formal Complaint — Northgate Invoice", name: "Northgate Billing", from: "billing@northgatehospital.example", receivedAt: "2026-08-05T09:00:00Z", body: "Dear Alexander,\n\nThank you for your email. We have escalated this to our accounts team and will revert within 10 working days.\n\nNorthgate Billing" }),
  msg({ id: "b3", threadId: "t-bea", subject: "Re: Formal Complaint — Northgate Invoice", name: "Northgate Billing", from: "billing@northgatehospital.example", receivedAt: "2026-08-12T09:00:00Z", body: "Dear Alexander,\n\nOur accounts team has reviewed the invoice. Could you confirm which consultation date you attended so we can correct it?\n\nNorthgate Billing" }),
];
const grants = [
  msg({ id: "i1", threadId: "t-ren", subject: "Energy Grants Online - Application Acknowledgement", name: "noreply", from: "noreply@myaccount.energyservice.example", auto: true, receivedAt: "2026-07-30T09:00:00Z", body: "Dear Applicant,\n\nWe acknowledge receipt of your grant application. Your reference is GRT-0099. Please do not reply to this email.\n\nRegional Energy Networks" }),
];
const amy = [
  msg({ id: "a1", threadId: "t-amy", subject: "Weekend", name: "Amy Byrne", from: "amy.byrne@outlook.com", receivedAt: "2026-08-17T09:00:00Z", body: "Hey Alexander,\n\nAre you free on Saturday or Sunday for lunch? Let me know which works.\n\nAmy" }),
];
const mineLast = [
  msg({ id: "n1", threadId: "t-tom", subject: "Site plan", name: "Tom Marlowe", from: "tom@marlowe.example", receivedAt: "2026-08-12T09:00:00Z", body: "Hi,\n\nCan you send the site plan?\n\nTom" }),
  msg({ id: "n2", threadId: "t-tom", subject: "Re: Site plan", mine: true, from: "tom@marlowe.example", receivedAt: "2026-08-13T09:00:00Z", body: "Hi Tom,\n\nAttached — let me know if you need the PDF too.\n\nAlexander" }),
];
const all = [...kobu, ...harrowby, ...northgate, ...grants, ...amy, ...mineLast];
holdMessages(all);
const index = all.map(idxOf);

const card = (p: Partial<Decision> & { decisionId: string; threadId: string; msgId: string; sender: string; name: string }): Decision => ({
  state: "pending", person: { personId: `p-${p.sender}`, name: p.name, role: "", initials: "X" }, urgency: "", kicker: "", headline: p.headline ?? "Payment failed", narrative: p.narrative ?? "KOBU said the direct debit failed and asked you to update the card.", workSteps: [],
  recommendedAction: { title: "Reply", buttonLabel: "Reply", outcome: "" }, alternatives: [], nextUp: "", confidence: 80, reasons: [], evidenceExcerpt: "",
  sourceRef: { providerMessageId: p.msgId, providerConversationId: p.threadId, sender: p.sender, receivedAt: "2026-08-14T09:00:00Z" }, ...p,
});
const waitingItem = (over: Partial<WaitingItem> = {}): WaitingItem => ({
  waitingId: "w1", direction: "owed_to_you", state: "watching", aging: "warming", counterpart: { personId: "p-sav", name: "Harrowby Property", role: "", initials: "SP" },
  subject: "Contractor visit", narrative: "Harrowby said their contractor would contact you within 5 working days.", waitingSince: "2026-08-14T09:00:00Z",
  nextStep: { at: "2026-08-21T09:00:00Z", description: "Review if still silent" }, softReview: { at: "2026-08-21T09:00:00Z", days: 7, due: false }, draftedNudge: "",
  sourceRef: { providerMessageId: "s1", providerConversationId: "t-sav", sender: "info@harrowby.example", receivedAt: "2026-08-14T09:00:00Z" }, ...over,
});
// Stub ctx: these tests hold all bodies locally, so no Gmail fetch (and no token) is ever reached.
const CTX = null as unknown as GoogleAccountContext;
const brief = (threadId: string, extra: { decisions?: Decision[]; waiting?: WaitingItem[] } = {}) => buildBrief({ ctx: CTX, threadId, index, decisions: extra.decisions ?? [], waiting: extra.waiting ?? [], myEmail: ME, now: NOW, model: null });

test("resolved payment: reconciled card → nothing to do, Clear + Open, story from the card", async () => {
  const b = await brief("t-kobu", { decisions: [card({ decisionId: "d-y1", threadId: "t-kobu", msgId: "y1", sender: "support@kobu.example", name: "KOBU", reconciled: { strength: "confirmed", why: "a later message confirmed the payment was received." }, replyDisposition: { disposition: "reply_needed", why: ["They ask you for something."] } })] });
  assert.ok(b);
  assert.equal(b.stance, "nothing");
  assert.match(b.verdict, /resolved/);
  assert.deepEqual(b.actions, ["resolve_card", "open_thread"]);
  const a = answerBrief(b);
  assert.match(a.lead!, /Nothing to do — it's resolved/);
  assert.match(a.prose, /direct debit failed/); // card narrative, not a re-read
  assert.match(a.prose, /Latest: KOBU Energy/);
  assert.match(answerWhy(b).prose, /later message settled it/);
});

test("waiting commitment: owed to you and not due → wait (Keep watching); gone quiet → nudge (Follow up · Mark as followed up · Keep watching)", async () => {
  const w = await brief("t-sav", { waiting: [waitingItem()] });
  assert.equal(w!.stance, "wait");
  assert.match(w!.verdict, /Nothing for you to do yet — Harrowby Property owes the next step/);
  assert.deepEqual(w!.actions, ["keep_waiting", "open_thread"]);
  assert.match(answerAdvice(w!).lead!, /I'd wait/);
  const due = await brief("t-sav", { waiting: [waitingItem({ softReview: { at: "2026-08-18T09:00:00Z", days: 4, due: true } })] });
  assert.equal(due!.stance, "nudge");
  assert.deepEqual(due!.actions, ["draft_followup", "nudge", "keep_waiting"]);
  assert.equal(due!.waitingId, "w1");
  assert.match(answerAdvice(due!).lead!, /nudge/);
});

test("complaint thread: they escalated, then asked a question → act (reply needed), story deterministic from the thread; compare shows what the latest adds", async () => {
  const b = await brief("t-bea");
  assert.equal(b!.stance, "act");
  assert.equal(b!.dispo?.disposition, "reply_needed");
  assert.deepEqual(b!.actions, ["draft_reply", "open_thread"]);
  assert.equal(b!.decisionId, "d-b3");
  const a = answerBrief(b!);
  assert.match(a.lead!, /needs a reply from you/);
  assert.match(a.prose, /3 messages since 1 Aug \(1 from you\)/);
  assert.match(a.prose, /it started with you: “I am writing to complain/);
  assert.match(a.prose, /Latest: Northgate Billing, .* — “Our accounts team has reviewed/);
  assert.match(a.prose, /They ask a direct question/);
  const c = answerCompare(b!, NOW);
  assert.match(c.lead!, /adds/);
  assert.match(c.prose, /Previous — Northgate Billing, 5 Aug/);
  assert.match(c.prose, /New in the latest: .*Could you confirm which consultation date/);
  assert.equal(targetFromThread(index, "t-bea")?.label, "Northgate Billing");
});

test("grant acknowledgement: automated noreply → nothing to do (Open only); newer → honest no", async () => {
  const b = await brief("t-ren");
  assert.equal(b!.stance, "nothing");
  assert.match(b!.verdict, /automated notice/);
  assert.deepEqual(b!.actions, ["open_thread"]);
  assert.equal(b!.who, "Myaccount");
  const n = answerNewer(b!, index, "i1", NOW);
  assert.match(n.lead!, /No — nothing newer since 30 Jul/);
});

test("reply-needed human email: a question with options → act, Review draft; mine last → wait (ball with them)", async () => {
  const b = await brief("t-amy");
  assert.equal(b!.stance, "act");
  assert.match(b!.why.join(" "), /direct question|options/);
  assert.match(answerAdvice(b!).lead!, /I'd reply — I can prepare the draft/);
  const n = await brief("t-tom");
  assert.equal(n!.stance, "wait");
  assert.match(n!.verdict, /Tom Marlowe owes the next step/);
  assert.match(n!.why[0]!, /Your message of 13 Aug is the latest/);
  assert.equal(answerCompare(n!).lead, "There's only one message from them here.");
});

test("follow-up classifier + gist", () => {
  assert.equal(classifyFollowup("Why?"), "why");
  assert.equal(classifyFollowup("why not"), "why");
  assert.equal(classifyFollowup("Anything newer?"), "newer");
  assert.equal(classifyFollowup("did they reply since?"), "newer");
  assert.equal(classifyFollowup("What would you do?"), "advice");
  assert.equal(classifyFollowup("should I reply?"), "advice");
  assert.equal(classifyFollowup("Compare with the previous email"), "compare");
  assert.equal(classifyFollowup("What happened?"), "brief");
  assert.equal(classifyFollowup("Draft a reply"), null);
  assert.equal(classifyFollowup("any email about energy?"), null);
  assert.equal(gist("Hi Alexander,\n\nThanks — your payment of €120 was received. Have a nice day.\n\nKOBU"), "Thanks — your payment of €120 was received.");
  assert.equal(gist("Dear Applicant,\n\nWe acknowledge receipt of your grant application. Your reference is GRT-0099."), "We acknowledge receipt of your grant application.");
});
