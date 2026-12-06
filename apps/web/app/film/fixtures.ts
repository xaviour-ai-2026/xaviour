/**
 * Film-capture fixtures — FICTIONAL demo data only, schema-validated against the
 * real product contracts so the scenes render exactly what production would.
 * Nothing here is read outside app/film/.
 */
import { z } from "zod";
import {
  DecisionSchema,
  type Decision,
  WaitingItemSchema,
  type WaitingItem,
  AskResponseSchema,
  type AskExchange,
} from "@xaviour/core/schemas";

const ref = (id: string, sender: string, at: string) => ({
  providerMessageId: id,
  providerConversationId: `${id}-thread`,
  sender,
  receivedAt: at,
});

/** Scene 1 — one hero decision plus two peeks, so the deck reads as "3 decisions". */
export const filmDecisions: Decision[] = z.array(DecisionSchema).parse([
  {
    decisionId: "f-partner-call",
    state: "pending",
    person: { personId: "fp-amara", name: "Amara Osei", role: "Partner", initials: "AO" },
    urgency: "Time-sensitive",
    kicker: "Partner call",
    company: "Brightline Ventures",
    chip: { tone: "soon", label: "Closes today" },
    headline: "Thursday 09:30 is the only slot that fits.",
    lead: "Thursday 09:30 is the only slot that fits.",
    narrative:
      "Amara offered three times for the partner call. Two collide with your board prep; 09:30 keeps Thursday's focus block intact.",
    context:
      "Amara offered three times for the partner call. Two collide with your board prep; 09:30 keeps Thursday's focus block intact.",
    workSteps: ["Read 9 messages", "Checked calendar", "Drafted reply"],
    recommendedAction: {
      title: "Confirm Thursday 09:30",
      buttonLabel: "Confirm 09:30",
      outcome: "I'll reply to Amara, hold the slot and add it to your calendar.",
    },
    primary: { key: "confirm", label: "Confirm 09:30", outcome: "I'll reply to Amara, hold the slot and add it to your calendar." },
    secondary: { key: "later", label: "Later", outcome: "Parked — it returns tomorrow morning." },
    alternatives: [
      { key: "tue", title: "Tuesday 15:00", detail: "Available, but it breaks your board-prep block." },
      { key: "push", title: "Ask for next week", detail: "Keeps this week clear, but the round timeline slips." },
    ],
    nextUp: "approve the Northstar redlines summary",
    confidence: 94,
    reasons: [
      { title: "Calendar fit", detail: "09:30 is open and leaves your Thursday deep-work block untouched." },
      { title: "Deadline protected", detail: "Amara's assistant holds the slots only until this evening." },
      { title: "Reply already prepared", detail: "The response confirms the slot without adding new commitments." },
    ],
    evidenceExcerpt:
      "We could do Tuesday 15:00, Thursday 09:30 or Friday 14:00 — could you confirm one today so I can lock the partners' calendars?",
    sourceRef: ref("fm-201", "amara@brightline.example", "2026-08-22T08:41:00Z"),
  },
  {
    decisionId: "f-northstar-redlines",
    state: "pending",
    person: { personId: "fp-northstar", name: "Northstar Legal", role: "Outside counsel", initials: "NL" },
    urgency: "Needs a yes or no",
    kicker: "Contract review",
    company: "Northstar Legal",
    chip: { tone: "calm", label: "Prepared" },
    headline: "Two redlines matter; the rest is standard.",
    lead: "Two redlines matter; the rest is standard.",
    narrative: "The revised agreement changes liability caps and the notice period. Everything else matches the last draft.",
    workSteps: ["Compared drafts", "Flagged 2 changes"],
    recommendedAction: { title: "Approve the summary", buttonLabel: "Approve summary", outcome: "I'll send your two comments back to Northstar." },
    alternatives: [{ key: "read", title: "Read the full draft", detail: "Open the agreement yourself before responding." }],
    nextUp: "nothing — your briefing will be complete",
    confidence: 91,
    reasons: [{ title: "Only material changes surfaced", detail: "16 of 18 clauses are unchanged from the prior draft." }],
    evidenceExcerpt: "Attached is the revised agreement with our redlines — happy to walk through §7 and §11 if useful.",
    sourceRef: ref("fm-202", "counsel@northstar.example", "2026-08-22T07:15:00Z"),
  },
  {
    decisionId: "f-offsite",
    state: "pending",
    person: { personId: "fp-lena", name: "Lena Fischer", role: "Chief of staff", initials: "LF" },
    urgency: "Important, not urgent",
    kicker: "Team offsite",
    company: "Internal",
    chip: { tone: "calm", label: "This week" },
    headline: "The October offsite needs a venue decision.",
    lead: "The October offsite needs a venue decision.",
    narrative: "Two venues hold availability for the same dates. Lena needs a pick by Friday to keep the group rate.",
    workSteps: ["Compared venues", "Checked budget"],
    recommendedAction: { title: "Pick the coast venue", buttonLabel: "Pick coast venue", outcome: "I'll confirm dates with Lena and hold the rate." },
    alternatives: [{ key: "city", title: "City venue", detail: "Cheaper, but half the team travels further." }],
    nextUp: "send the venue confirmation",
    confidence: 88,
    reasons: [{ title: "Budget fit", detail: "The group rate lands 12% under the offsite budget." }],
    evidenceExcerpt: "Both venues will hold the October dates until Friday — which one should I confirm?",
    sourceRef: ref("fm-203", "lena@internal.example", "2026-08-21T16:02:00Z"),
  },
]);

export const FILM_DONE_MSG = "Handled — reply sent and Thursday 09:30 is on your calendar.";

/** Scene 3 — the Northstar commitment (phase A of the waiting scene). */
export const filmWaiting: WaitingItem = WaitingItemSchema.parse({
  waitingId: "fw-northstar",
  direction: "owed_to_you",
  state: "watching",
  aging: "calm",
  counterpart: { personId: "fp-northstar", name: "Northstar Legal", role: "Outside counsel", initials: "NL" },
  subject: "Revised agreement",
  narrative:
    "Their partner promised the revised agreement by Friday. Xaviour is watching the thread — nothing is needed from you.",
  waitingSince: "2026-08-19T10:20:00Z",
  nextStep: { at: "2026-08-28T17:00:00Z", description: "If nothing arrives by Friday afternoon, a gentle nudge is ready." },
  draftedNudge:
    "Hi — just checking in on the revised agreement you mentioned for Friday. No rush if it's still in review; a quick note on timing would help us plan.",
  sourceRef: ref("fm-210", "counsel@northstar.example", "2026-08-19T10:20:00Z"),
});

/** Scene 4 — the Ask answer, validated against the real AskResponse contract. */
export const filmAskExchange: AskExchange = {
  exchangeId: "fx-northstar",
  userText: "What happened with Northstar?",
  at: "2026-08-22T17:05:00Z",
  response: AskResponseSchema.parse({
    lead: "Northstar sent the revised agreement an hour ago.",
    prose:
      "They kept their Friday promise early. Only two clauses changed — liability caps and the notice period — and your review call on Monday still stands.",
    grounding: "known",
    evidence: [
      { label: "Reply received", detail: "counsel@northstar.example · today 16:12 · “Revised agreement attached”" },
      { label: "Commitment closed", detail: "Watching since Tuesday · promised Friday · arrived a day early" },
    ],
    objects: [
      {
        kind: "waiting",
        id: "fw-northstar",
        title: "Revised agreement — Northstar Legal",
        subtitle: "Reply received · no longer watching",
        meta: ["Promised Friday", "Arrived Thu 16:12"],
      },
      {
        kind: "thread",
        id: "ft-northstar",
        title: "Agreement redlines · 6 messages",
        subtitle: "Northstar Legal · since 14 Aug",
        meta: ["2 clauses changed"],
      },
      {
        kind: "event",
        id: "fe-review",
        title: "Northstar review call",
        subtitle: "Monday 10:00 · 30 min",
        meta: ["Calendar"],
      },
    ],
  }),
};
