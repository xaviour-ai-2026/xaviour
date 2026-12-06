import { z } from "zod";
import { DecisionSchema, type Decision } from "@xaviour/core/schemas";

const ref = (id: string, sender: string, at: string) => ({
  providerMessageId: id,
  providerConversationId: `${id}-thread`,
  sender,
  receivedAt: at,
});

export const seedDecisions: Decision[] = z.array(DecisionSchema).parse([
  {
    decisionId: "d-panel-slot",
    state: "pending",
    person: { personId: "p-priya", name: "Priya Nair", role: "Accelerator · Programme lead", initials: "PN" },
    urgency: "Time-sensitive",
    kicker: "Your choice, already prepared",
    headline: "Thursday at 10:30 is your best option.",
    narrative:
      "Priya needs your panel-interview slot before the booking window closes. I read the thread, checked your calendar and protected your focus blocks.",
    workSteps: ["Read 14 messages", "Checked calendar", "Drafted reply"],
    recommendedAction: {
      title: "Confirm Thursday at 10:30",
      buttonLabel: "Confirm Thursday 10:30",
      outcome: "I'll reply, add the event and continue tracking the thread.",
    },
    alternatives: [
      { key: "tuesday", title: "Tuesday at 14:00", detail: "Available, but it breaks your protected focus block." },
      { key: "next-week", title: "Ask for next week", detail: "Keeps this week clear, but risks losing the panel window." },
    ],
    nextUp: "approve an investor introduction",
    confidence: 96,
    reasons: [
      { title: "Calendar fit", detail: "Thursday is open and does not fragment your deep-work blocks." },
      { title: "Deadline protected", detail: "The booking window closes tomorrow, so a same-day confirmation removes the risk." },
      { title: "Reply already prepared", detail: "The response confirms the slot without creating any extra commitment." },
    ],
    evidenceExcerpt:
      "Hi — the remaining panel slots are Tuesday at 14:00 and Thursday at 10:30. Could you confirm one before the booking window closes tomorrow?",
    sourceRef: ref("m-1102", "priya.nair@forgeaccel.example", "2026-07-30T16:05:00Z"),
  },
  {
    decisionId: "d-investor-intro",
    state: "pending",
    person: { personId: "p-daniel", name: "Daniel Kovač", role: "Innovation hub · Trusted connector", initials: "DK" },
    urgency: "Needs a yes or no",
    kicker: "A relationship decision",
    headline: "This is the right moment to accept the introduction.",
    narrative:
      "Daniel offered a warm introduction to an angel who backs early-stage productivity companies. I checked the investor fit and your earlier conversation: you wanted to wait until the new prototype was ready. It is ready now.",
    workSteps: ["Read relationship history", "Checked investor fit", "Prepared context"],
    recommendedAction: {
      title: "Say yes — make the introduction",
      buttonLabel: "Approve the introduction",
      outcome: "I'll thank Daniel and prepare a concise founder context paragraph for the forward.",
    },
    alternatives: [
      { key: "wait", title: "Wait two weeks", detail: "Hold until the next product milestone." },
      { key: "ask-name", title: "Ask for the investor name", detail: "Get the identity and thesis before accepting." },
    ],
    nextUp: "send Sofia three focused deck notes",
    confidence: 89,
    reasons: [
      { title: "Your previous intent", detail: "You asked Daniel to reconnect after the next working prototype." },
      { title: "Strong relevance", detail: "The investor focuses on productivity and future-of-work products." },
      { title: "Low commitment", detail: "This only authorises an introduction; it does not accept a meeting or terms." },
    ],
    evidenceExcerpt:
      "The prototype looks strong. I know an angel who invests in future-of-work tools. Happy for me to make an intro?",
    sourceRef: ref("m-1099", "daniel@rdi-hub.example", "2026-07-30T12:44:00Z"),
  },
  {
    decisionId: "d-deck-notes",
    state: "pending",
    person: { personId: "p-sofia", name: "Sofia Marques", role: "Co-founder", initials: "SM" },
    urgency: "Important, not urgent",
    kicker: "A full review, reduced to the essentials",
    headline: "Only three changes materially improve the deck.",
    narrative:
      "Sofia sent the revised go-to-market deck. I reviewed all 18 slides against your previous comments. Most of it is ready; these three changes sharpen the story without asking you to reread the file.",
    workSteps: ["Reviewed 18 slides", "Compared prior feedback", "Prepared 3 notes"],
    recommendedAction: {
      title: "Send the three focused notes",
      buttonLabel: "Send the review notes",
      outcome: "I'll send the exact slide references and wording. The original deck remains untouched.",
    },
    alternatives: [
      { key: "approve-as-is", title: "Approve the deck as-is", detail: "Tell Sofia it is ready with no additional changes." },
      { key: "open-deck", title: "Open the full deck", detail: "Review every slide yourself before responding." },
    ],
    nextUp: "nothing — your briefing will be complete",
    confidence: 92,
    reasons: [
      { title: "Problem first", detail: "Your strongest positioning leads with time lost to reading, not “AI email”." },
      { title: "Narrative consistency", detail: "One slide reintroduces features before the user outcome is established." },
      { title: "Pricing clarity", detail: "The pricing slide mixes early access and future enterprise packaging." },
    ],
    evidenceExcerpt:
      "I tightened the problem and updated the product screens. Could you give this one final read before I send it to the mentor?",
    sourceRef: ref("m-1041", "sofia@parallel.example", "2026-07-30T09:12:00Z"),
  },
]);
