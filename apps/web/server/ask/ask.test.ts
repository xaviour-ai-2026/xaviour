/**
 * Ask Xaviour MVP tests — routing, entity resolution, deterministic answerers and
 * the synthesis discipline with a stub provider. No Bedrock, no Gmail, no disk.
 * Run: pnpm test:ask
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Decision, WaitingItem } from "@xaviour/core/schemas";
import type { IndexedMessage } from "../pipeline/indexer";
import { Pseudonymizer } from "../pseudo/pseudonymizer";
import type { AdjudicationProvider, ProviderResult } from "../ai/adjudicator";
import { answerDetail, answerMissed, answerOwedByMe, answerRecall, answerStateFromCards, answerUnanswered, answerWaiting, answerLastContact, narrativeOf, parseTagged, synthesize, timeWindow, ASK_LIMITS } from "./answer";
import { buildModelPayload, type AskFacts } from "./context";
import { buildDirectory, classifyIntent, classifyTurn, resolveTarget, route } from "./resolve";
import { queryTerms } from "./search";
import { actionFor } from "./ask";

const NOW = Date.parse("2026-08-19T12:00:00Z");
const idx = (p: Partial<IndexedMessage> & { fromEmail: string; receivedAt: string }): IndexedMessage => ({ id: p.id ?? `${p.fromEmail}-${p.receivedAt}`, threadId: p.threadId ?? `t-${p.fromEmail}`, fromName: p.fromName ?? "", subject: p.subject ?? "Hello", inInbox: true, unread: false, sentByMe: p.sentByMe ?? false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [], category: "human", ...p });
const index: IndexedMessage[] = [
  idx({ fromEmail: "info@harrowby.example", fromName: "Harrowby Property", subject: "Contractor visit", receivedAt: "2026-08-14T09:00:00Z", threadId: "t-sav" }),
  idx({ fromEmail: "support@kobu.example", fromName: "KOBU Energy", subject: "Payment update", receivedAt: "2026-08-16T09:00:00Z", threadId: "t-kobu" }),
  idx({ fromEmail: "amy.byrne@outlook.com", fromName: "Amy Byrne", subject: "Weekend", receivedAt: "2026-08-10T09:00:00Z", threadId: "t-amy" }),
  idx({ fromEmail: "amy@otherco.example", fromName: "Amy Walsh", subject: "Invoice", receivedAt: "2026-08-01T09:00:00Z", threadId: "t-amy2" }),
  idx({ fromEmail: "tom@marlowe.example", fromName: "Tom Marlowe", subject: "Site plan", receivedAt: "2026-08-12T09:00:00Z", threadId: "t-tom" }),
  idx({ fromEmail: "me@x.ie", sentByMe: true, subject: "Re: Site plan", receivedAt: "2026-08-13T09:00:00Z", threadId: "t-tom", id: "mine-tom" }),
];
const dir = buildDirectory(index, []);
const waiting: WaitingItem[] = [{
  waitingId: "w1", direction: "owed_to_you", state: "watching", aging: "warming", counterpart: { personId: "p-sav", name: "Harrowby Property", role: "", initials: "SP" },
  subject: "Contractor visit", narrative: "Harrowby said their contractor would contact you.", waitingSince: "2026-08-14T09:00:00Z",
  nextStep: { at: "2026-08-21T09:00:00Z", description: "Review if still silent" }, softReview: { at: "2026-08-21T09:00:00Z", days: 7, due: false }, draftedNudge: "",
  sourceRef: { providerMessageId: "m-sav", providerConversationId: "t-sav", sender: "info@harrowby.example", receivedAt: "2026-08-14T09:00:00Z" },
}];
const decision = (p: Partial<Decision> & { decisionId: string; sender: string; name: string }): Decision => ({
  state: "pending", person: { personId: `p-${p.sender}`, name: p.name, role: "", initials: "X" }, urgency: "", kicker: "", headline: p.headline ?? "Payment failed", narrative: p.narrative ?? "KOBU said the payment failed.", workSteps: [],
  recommendedAction: { title: "Reply", buttonLabel: "Reply", outcome: "" }, alternatives: [], nextUp: "", confidence: 80, reasons: [], evidenceExcerpt: "",
  sourceRef: { providerMessageId: `m-${p.sender}`, providerConversationId: `t-${p.sender}`, sender: p.sender, receivedAt: "2026-08-16T09:00:00Z" }, ...p,
});
const facts = (over: Partial<AskFacts>): AskFacts => ({ waiting: [], decisions: [], threads: [], mySent: [], calendar: [], sources: [], bodiesFetched: 0, waitingLabels: new Map(), ...over });

test("intent routing covers the validation set deterministically", () => {
  const cases: [string, string][] = [
    ["What am I waiting on?", "waiting"], ["What am I waiting on from Harrowby?", "waiting"], ["Who haven't I heard back from?", "waiting"],
    ["What happened with KOBU?", "state"], ["Did the KOBU payment resolve?", "state"], ["What happened with Anthropic support?", "state"],
    ["Who haven't I replied to?", "unanswered"], ["Summarise my history with Amy.", "history"], ["Did I promise anything to Tom?", "owed_by_me"],
    ["Draft a reply to Stillorgan.", "draft"], ["When did Olivia last message me?", "last_contact"], ["Anything important I missed while I was away?", "missed"],
    ["Ignore future messages like this.", "action"], ["Clear the KOBU issue.", "action"],
  ];
  for (const [q, want] of cases) assert.equal(classifyIntent(q, false).intent, want, q);
  assert.equal(classifyIntent("Make that shorter and warmer.", true).intent, "revise");
  assert.equal(classifyIntent("Make that shorter and warmer.", false).intent, "revise"); // no draft → deterministic "no draft yet", never a model call
});

test("entity resolution: organisation by domain/name, person by name, ambiguity surfaced", () => {
  assert.equal(resolveTarget("What am I waiting on from Harrowby?", dir, { decisions: [], waiting }).target?.emails[0], "info@harrowby.example");
  assert.equal(resolveTarget("Did KOBU actually take the payment?", dir, { decisions: [], waiting: [] }).target?.label, "KOBU Energy");
  assert.equal(resolveTarget("Did I promise anything to Tom?", dir, { decisions: [], waiting: [] }).target?.emails[0], "tom@marlowe.example");
  const amy = resolveTarget("Summarise my history with Amy.", dir, { decisions: [], waiting: [] });
  assert.ok(amy.ambiguous && amy.ambiguous.length === 2, "two Amys → ambiguous");
  assert.equal(resolveTarget("Who haven't I replied to?", dir, { decisions: [], waiting: [] }).target, undefined);
  const ba = buildDirectory([idx({ fromEmail: "customerservices@messages.ba.com", fromName: "British Airways", receivedAt: "2026-08-01T09:00:00Z" })], []);
  assert.equal(resolveTarget("Ignore future messages like this.", ba, { decisions: [], waiting: [] }).target, undefined, "generic words never hit an organisation");
});

test("follow-ups inherit the session target; a revision needs a live draft", () => {
  const sess = { target: { label: "KOBU Energy", emails: ["support@kobu.example"], domain: "kobu.example", matchedBy: "sender" as const }, hasDraft: false };
  const r = route("Draft a reply.", { dir, decisions: [], waiting: [], session: sess });
  assert.equal(r.intent, "draft"); assert.equal(r.target?.matchedBy, "session");
  const r2 = route("Make it shorter.", { dir, decisions: [], waiting: [], session: { ...sess, hasDraft: true } });
  assert.equal(r2.intent, "revise"); assert.equal(r2.instruction, "Make it shorter.");
  assert.equal(route("Draft it anyway", { dir, decisions: [], waiting: [], session: sess }).force, true);
});

test("waiting answer: narrates the commitment, its age and the absence of a timeframe — no deadline invented", () => {
  const a = answerWaiting(facts({ target: { label: "Harrowby", emails: ["info@harrowby.example"], matchedBy: "sender" }, waiting }), NOW);
  assert.equal(a.lead, "Harrowby Property owes you the next update."); assert.match(a.prose, /^Harrowby Property — “Contractor visit”: Harrowby said their contractor would contact you/);
  assert.match(a.prose, /No timeframe was given/);
  assert.match(a.prose, /for 5 days/);
  assert.doesNotMatch(a.prose, /overdue|deadline/i);
  assert.equal(a.grounding, "known"); assert.equal(a.suggest, "keep_waiting");
  assert.match(answerWaiting(facts({ target: { label: "Tom", emails: ["tom@marlowe.example"], matchedBy: "sender" } }), NOW).lead!, /Nothing is open/);
});

test("unanswered + missed are read from reply dispositions; no cards → plain 'nobody'", () => {
  const ds = [decision({ decisionId: "d-1", sender: "a@x.ie", name: "Ann Lee", replyDisposition: { disposition: "reply_needed", why: ["They ask a direct question."] } }), decision({ decisionId: "d-2", sender: "b@x.ie", name: "Bob Ray", replyDisposition: { disposition: "waiting", why: [] } }), decision({ decisionId: "d-3", sender: "c@x.ie", name: "Cal Dee", replyDisposition: { disposition: "uncertain", why: [] } })];
  const a = answerUnanswered(facts({ decisions: ds }), NOW);
  assert.equal(a.lead, "One person needs a reply, 1 possibly."); assert.match(a.prose, /^• Ann Lee/); assert.match(a.prose, /Possibly.*\n• Cal Dee/); assert.doesNotMatch(a.prose, /Bob/);
  assert.equal(a.suggest, "draft_reply");
  assert.match(answerUnanswered(facts({}), NOW).lead!, /Nobody is waiting/);
  assert.match(answerMissed(facts({ decisions: ds, waiting }), 2, NOW).prose, /1 person needs a reply \(Ann\); 2 in Review/);
});

test("owed-by-me quotes my own commitment sentence and labels it inferred; nothing held → unknown", () => {
  const mine = { id: "mine-tom", threadId: "t-tom", from: { name: "Me", email: "me@x.ie" }, to: ["tom@marlowe.example"], subject: "Re: Site plan", snippet: "", bodyText: "Thanks Tom. I'll send the revised plan by Friday.\n\nAlexander", receivedAt: "2026-08-13T09:00:00Z", labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: true };
  const a = answerOwedByMe(facts({ target: { label: "Tom Marlowe", emails: ["tom@marlowe.example"], matchedBy: "person" }, mySent: [mine] }), NOW);
  assert.match(a.lead!, /^Possibly/); assert.equal(a.prose, "You wrote 6 days ago: “I'll send the revised plan by Friday.”");
  assert.equal(a.grounding, "inferred");
  assert.equal(answerOwedByMe(facts({ target: { label: "Tom Marlowe", emails: ["tom@marlowe.example"], matchedBy: "person" } }), NOW).grounding, "unknown");
});

test("state from cards: reconciliation answers without the model; nothing known → null (synthesis)", () => {
  const d = decision({ decisionId: "d-y", sender: "support@kobu.example", name: "KOBU Energy", reconciled: { strength: "confirmed", why: "A later receipt confirms the payment went through." } });
  const a = answerStateFromCards(facts({ decisions: [d] }), NOW);
  assert.ok(a); assert.equal(a.lead, "It's resolved."); assert.match(a.prose, /KOBU said the payment failed\. A later message settled it: A later receipt/); assert.equal(a.grounding, "known"); assert.equal(a.objects?.[0]?.kind, "decision"); assert.equal(a.clearable, true);
  assert.equal(answerStateFromCards(facts({}), NOW), null);
});

test("last contact reads the newest inbound + my newest message; unknown person → ask", () => {
  const f = facts({ target: { label: "Tom Marlowe", emails: ["tom@marlowe.example"], matchedBy: "person" }, threads: [{ threadId: "t-tom", subject: "Site plan", lastAt: "2026-08-13T09:00:00Z", messages: [{ id: "mine-tom", from: "You", fromEmail: "me@x.ie", at: "2026-08-13T09:00:00Z", mine: true, inbox: false }, { id: "n1", from: "Tom Marlowe", fromEmail: "tom@marlowe.example", at: "2026-08-12T09:00:00Z", mine: false, inbox: true }] }] });
  const a = answerLastContact(f, NOW);
  assert.equal(a.lead, "Tom Marlowe last messaged you 7 days ago."); assert.match(a.prose, /^12 Aug — “Site plan”\. You last wrote to them 6 days ago — after that, so the ball is with them\./); assert.equal(a.objects?.[0]?.kind, "message");
  assert.equal(answerLastContact(facts({}), NOW).grounding, "unknown");
});

test("model payload is pseudonymized, bounded, and refs map back to real messages", () => {
  const pseudo = new Pseudonymizer();
  const f = facts({ target: { label: "Tom Marlowe", emails: ["tom@marlowe.example"], matchedBy: "person" }, threads: [{ threadId: "t-tom", subject: "Site plan from Tom Marlowe", lastAt: "2026-08-12T09:00:00Z", messages: [{ id: "n1", from: "Tom Marlowe", fromEmail: "tom@marlowe.example", at: "2026-08-12T09:00:00Z", mine: false, inbox: true, body: "Hi Alexander, call me on +353 87 123 4567.\n\nThanks,\nNik" }] }] });
  const { payload, refs } = buildModelPayload("Did I promise anything to Tom Marlowe?", f, pseudo, new Date(NOW));
  const s = JSON.stringify(payload);
  assert.doesNotMatch(s, /Tom|Alexander|4567|marlowe/);
  assert.match(s, /PERSON_\d+/); assert.match(s, /\[PHONE\]/);
  assert.deepEqual(refs.get("t1.m1"), { threadId: "t-tom", messageId: "n1" });
  assert.ok(s.length < 14_000);
});

function stub(reply: (user: string) => string): AdjudicationProvider {
  return { modelId: "stub", judge: async () => { throw new Error("unused"); }, complete: async (_s: string, user: string): Promise<ProviderResult> => ({ text: reply(user), usage: { inputTokens: 800, outputTokens: 120 }, modelId: "stub" }) };
}

test("synthesis: one call, JSON validated, tokens re-identified, grounding and evidence carried, ledger recorded", async () => {
  const pseudo = new Pseudonymizer();
  const f = facts({ target: { label: "Tom Marlowe", emails: ["tom@marlowe.example"], matchedBy: "person" }, threads: [{ threadId: "t-tom", subject: "Site plan", lastAt: "2026-08-12T09:00:00Z", messages: [{ id: "n1", from: "Tom Marlowe", fromEmail: "tom@marlowe.example", at: "2026-08-12T09:00:00Z", mine: false, inbox: true, body: "Can you send the revised plan?" }] }] });
  const records: string[] = [];
  const res = await synthesize("What happened with Tom?", f, stub((u) => { assert.doesNotMatch(u, /Tom/); return `ANSWER: PERSON_1 asked you for the revised plan; nothing newer arrived.\nGROUNDING: known\nEVIDENCE: t1.m1 — the ask\nSUGGEST: draft_reply`; }), pseudo, { route: "state", record: (_id, action) => { records.push(action); }, now: () => NOW });
  assert.equal(res.outcome, "ok"); assert.equal(res.calls, 1);
  assert.equal(res.answer?.prose, "Tom Marlowe asked you for the revised plan; nothing newer arrived.");
  assert.equal(res.answer?.grounding, "known"); assert.equal(res.answer?.suggest, "draft_reply");
  assert.equal(res.answer?.evidence[0]?.label, "Site plan · Tom Marlowe · 2026-08-12");
  assert.deepEqual(records, ["ask_state"]);
  assert.ok(res.costUsd > 0 && res.costUsd < ASK_LIMITS.maxCostUsdPerRun);
});

test("synthesis: malformed output is not retried; budget caps are the drafting-style ceilings", async () => {
  const res = await synthesize("q", facts({}), stub(() => "I think the payment went through."), new Pseudonymizer(), { route: "state", record: () => {}, now: () => NOW });
  assert.equal(res.outcome, "malformed"); assert.equal(res.calls, 1);
  assert.equal(ASK_LIMITS.maxCallsPerRun, 2); assert.equal(ASK_LIMITS.maxOutputTokens, 500); assert.equal(ASK_LIMITS.maxCostUsdPerRun, 0.1);
});

test("tagged-line parsing survives quotes, newlines and a missing SUGGEST; garbage is rejected", () => {
  const ok = parseTagged(`ANSWER: They said "booking confirmed" — twice.\nSecond line.\nGROUNDING: mixed\nEVIDENCE: t1.m1 — the "confirmation"; t1.m2 — receipt\nSUGGEST: none`);
  assert.ok(ok.ok); if (ok.ok) { assert.equal(ok.data.answer, `They said "booking confirmed" — twice.\nSecond line.`); assert.equal(ok.data.evidence.length, 2); assert.equal(ok.data.suggest, null); }
  const noSuggest = parseTagged("ANSWER: fine\nGROUNDING: known\nEVIDENCE: none");
  assert.ok(noSuggest.ok);
  assert.equal(parseTagged("Sure! The payment resolved.").ok, false);
});

test("locked decisions: draft labels follow the disposition; learning scope is two distinct actions; Tell me more is not a model call", () => {
  assert.equal(actionFor("draft_reply", { dispo: "reply_needed" }).label, "Review draft");
  assert.equal(actionFor("draft_reply", { dispo: "uncertain" }).label, "Write a reply");
  assert.equal(actionFor("draft_reply", {}).label, "Write a reply");
  assert.equal(actionFor("keep_waiting", {}).label, "Keep watching"); assert.equal(actionFor("draft_followup", {}).label, "Follow up");
  assert.equal(actionFor("ignore_once", {}).label, "This item only"); assert.match(actionFor("ignore_sender", {}).label, /^Learn this for similar future mail$/);
  assert.match(actionFor("tell_more", {}).outcome, /No model call/); assert.match(actionFor("explain", {}).outcome, /one model call/);
});

test("v2 routing: recall / more / detail intents; pronouns (she/he) inherit the session target; unknown names are surfaced, not guessed", () => {
  assert.equal(classifyIntent("Do you remember my reservation from last week?", false).intent, "recall");
  assert.equal(classifyIntent("Tell me more about it.", false).intent, "more");
  assert.equal(classifyIntent("Was parking mentioned?", false).intent, "detail");
  const sess = { target: { label: "Olivia O'Gorman", emails: ["olivia@x.ie"], matchedBy: "person" as const }, hasDraft: false };
  const r = route("When did she last write?", { dir, decisions: [], waiting: [], session: sess });
  assert.equal(r.intent, "last_contact"); assert.equal(r.target?.label, "Olivia O'Gorman");
  const u = route("What happened with Stillorgan?", { dir, decisions: [], waiting: [], session: { hasDraft: false } });
  assert.equal(u.intent, "state"); assert.equal(u.unresolvedName, "Stillorgan"); assert.equal(u.target, undefined);
});

test("v2 objects: answers carry allowlisted objects; recall finds the booking in the asked window; detail reads the active thread; narrative drops boilerplate", () => {
  const w = answerWaiting(facts({ target: { label: "Harrowby", emails: ["info@harrowby.example"], matchedBy: "sender" }, waiting }), NOW);
  assert.equal(w.objects?.[0]?.kind, "waiting"); assert.equal(w.objects?.[0]?.title, "Contractor visit");
  const ix = [
    idx({ fromEmail: "bookings@restaurant.example", fromName: "Harbour Kitchen", subject: "Your reservation is confirmed — Friday 19:30", receivedAt: "2026-08-12T10:00:00Z", threadId: "t-res", id: "m-res" }),
    idx({ fromEmail: "bookings@restaurant.example", fromName: "Harbour Kitchen", subject: "Your reservation is confirmed — Saturday", receivedAt: "2026-07-01T10:00:00Z", threadId: "t-old", id: "m-old" }),
    idx({ fromEmail: "news@shop.example", fromName: "Shop", subject: "Summer sale", receivedAt: "2026-08-13T10:00:00Z", threadId: "t-sale", id: "m-sale" }),
  ];
  const rc = answerRecall("Do you remember my reservation from last week?", ix, [{ id: "m-res", bodyText: "Table for two at 19:30, the old town. Parking is available on Quay St." }], NOW);
  assert.match(rc.lead!, /^Found it — “Your reservation is confirmed — Friday 19:30”, from last week\./);
  assert.equal(rc.objects?.[0]?.kind, "reservation"); assert.equal(rc.threadId, "t-res"); assert.equal(rc.grounding, "known");
  assert.deepEqual(timeWindow("from last week", NOW)?.label, "last week");
  const f = facts({ threads: [{ threadId: "t-res", subject: "Your reservation is confirmed — Friday 19:30", lastAt: "2026-08-12T10:00:00Z", messages: [{ id: "m-res", from: "Harbour Kitchen", fromEmail: "bookings@restaurant.example", at: "2026-08-12T10:00:00Z", mine: false, inbox: true, body: "Table for two at 19:30, the old town. Parking is available on Quay St." }] }] });
  const d = answerDetail("Was parking mentioned?", f, "t-res", NOW);
  assert.equal(d.lead, "Yes — parking comes up."); assert.match(d.prose, /Parking is available on Quay St\./); assert.equal(d.grounding, "known");
  assert.match(answerDetail("Was a deposit mentioned?", f, "t-res", NOW).lead!, /^No — deposit isn't mentioned\./);
  assert.equal(narrativeOf("KOBU says there is a failed payment. Xaviour never pays, sends or deletes anything — this only tracks where you are with it. A later message reconciled it."), "KOBU says there is a failed payment. A later message updated it.");
  const none = answerRecall("Do you remember my flight from last month?", ix, [], NOW);
  assert.equal(none.grounding, "unknown"); assert.match(none.lead!, /I don't see a event like that|I don't see an? event/);
});

test("turn classifier: continue | refine | switch | clarify | back — old search terms never leak into a new topic", () => {
  const northgate = ["complaint", "northgate", "hospital"];
  const cls = (t: string, lastTerms: string[], hasObject = lastTerms.length > 0) => classifyTurn(t, { hasObject, lastTerms, terms: queryTerms(t) }).kind;
  assert.equal(cls("It was about Careline…", northgate), "refine");
  assert.equal(cls("What about the application acknowledgement?", ["irish", "grant"]), "refine");
  assert.equal(cls("Ok another topic, when did I apply for an Irish grant?", northgate), "switch");
  assert.equal(cls("When did I apply for an Irish grant?", northgate), "switch"); // no overlap → fresh
  assert.equal(cls("what happened next?", northgate), "continue");
  assert.equal(cls("what happened next?", []), "clarify");
  assert.equal(cls("Go back to the Northgate complaint", ["irish", "grant"]), "back");
  // generic words alone never resolve an entity; "when did I apply…" is a search, not a person lookup
  const dirIrish = buildDirectory([idx({ fromEmail: "info@irishrail.ie", fromName: "Iarnród Éireann Irish Rail", receivedAt: "2026-06-01T09:00:00Z" })], []);
  assert.equal(resolveTarget("when did I apply for an Irish grant?", dirIrish, { decisions: [], waiting: [] }).target, undefined);
  assert.equal(classifyIntent("when did I apply for an Irish grant?", false).intent, "topic");
});
