import { z } from "zod";
import { PersonSchema, type Person } from "@xaviour/core/schemas";

/** Demo cast — generic names, deliberately not the prototype's. */
const ref = (id: string, sender: string, at: string) => ({
  providerMessageId: id,
  providerConversationId: `${id}-thread`,
  sender,
  receivedAt: at,
});

export const seedPeople: Person[] = z.array(PersonSchema).parse([
  {
    personId: "p-sofia",
    name: "Sofia Marques",
    role: "Co-founder",
    initials: "SM",
    trustLabel: "High trust",
    narrative:
      "Sofia is your most frequent strategic collaborator. She prefers asynchronous review, sends working drafts rather than polished asks, and expects direct notes over long explanations.",
    cadence: { health: "healthy", description: "Several exchanges a week, replies same day." },
    facts: [
      {
        factId: "f-sofia-promise",
        kind: "promise",
        label: "Current promise",
        value: "You will send deck notes tonight.",
        provenance: {
          learnedFromMessages: 6,
          lastConfirmedAt: "2026-07-30T09:12:00Z",
          sourceRef: ref("m-1041", "sofia@parallel.example", "2026-07-30T09:12:00Z"),
        },
      },
      {
        factId: "f-sofia-prefers",
        kind: "prefers",
        label: "Preferred tone",
        value: "Direct, warm and concise.",
        provenance: { learnedFromMessages: 23, lastConfirmedAt: "2026-07-28T17:40:00Z" },
      },
      {
        factId: "f-sofia-context",
        kind: "context",
        label: "Live context",
        value: "Go-to-market deck v3.",
        provenance: { learnedFromMessages: 4, lastConfirmedAt: "2026-07-30T09:12:00Z" },
      },
      {
        factId: "f-sofia-posture",
        kind: "posture",
        label: "Agent posture",
        value: "Surface strategy; suppress routine updates.",
        provenance: { learnedFromMessages: 11, lastConfirmedAt: "2026-07-25T08:00:00Z" },
      },
    ],
  },
  {
    personId: "p-priya",
    name: "Priya Nair",
    role: "Accelerator · Programme lead",
    initials: "PN",
    trustLabel: "Time-sensitive",
    narrative:
      "Priya coordinates structured programme deadlines. Her messages often contain real booking windows, so Xaviour treats explicit dates as commitments rather than ordinary email.",
    cadence: { health: "healthy", description: "Bursts around programme milestones." },
    facts: [
      {
        factId: "f-priya-promise",
        kind: "promise",
        label: "Current promise",
        value: "Confirm panel slot today.",
        provenance: {
          learnedFromMessages: 3,
          lastConfirmedAt: "2026-07-30T16:05:00Z",
          sourceRef: ref("m-1102", "priya.nair@forgeaccel.example", "2026-07-30T16:05:00Z"),
        },
      },
      {
        factId: "f-priya-prefers",
        kind: "prefers",
        label: "Preferred tone",
        value: "Professional and appreciative.",
        provenance: { learnedFromMessages: 9, lastConfirmedAt: "2026-07-22T10:30:00Z" },
      },
      {
        factId: "f-priya-posture",
        kind: "posture",
        label: "Agent posture",
        value: "Protect deadlines; propose calendar fit.",
        provenance: { learnedFromMessages: 7, lastConfirmedAt: "2026-07-29T11:00:00Z" },
      },
    ],
  },
  {
    personId: "p-marcus",
    name: "Marcus Webb",
    role: "Customer architecture · Collaborative",
    initials: "MW",
    trustLabel: "Collaborative",
    narrative:
      "Marcus works asynchronously and usually delivers after one gentle reminder. Xaviour waits three business days before suggesting a nudge unless a customer deadline is at risk.",
    cadence: { health: "cooling", description: "Quiet for three days on an open request." },
    facts: [
      {
        factId: "f-marcus-owes",
        kind: "owes",
        label: "Owes you",
        value: "Updated architecture diagram, due tomorrow.",
        provenance: {
          learnedFromMessages: 5,
          lastConfirmedAt: "2026-07-28T14:20:00Z",
          sourceRef: ref("m-0961", "marcus.webb@nordstack.example", "2026-07-28T14:20:00Z"),
        },
      },
      {
        factId: "f-marcus-prefers",
        kind: "prefers",
        label: "Preferred tone",
        value: "Friendly and specific.",
        provenance: { learnedFromMessages: 12, lastConfirmedAt: "2026-07-20T09:00:00Z" },
      },
      {
        factId: "f-marcus-posture",
        kind: "posture",
        label: "Agent posture",
        value: "Wait, then nudge once.",
        provenance: { learnedFromMessages: 8, lastConfirmedAt: "2026-07-26T15:45:00Z" },
      },
    ],
  },
  {
    personId: "p-daniel",
    name: "Daniel Kovač",
    role: "Innovation hub · Trusted connector",
    initials: "DK",
    trustLabel: "High leverage",
    narrative:
      "Daniel appears around milestones and introductions. His messages are infrequent but high leverage, so Xaviour surfaces them as relationship decisions rather than ordinary correspondence.",
    cadence: { health: "healthy", description: "Every few weeks, always substantive." },
    facts: [
      {
        factId: "f-daniel-context",
        kind: "context",
        label: "Live context",
        value: "Angel introduction offer.",
        provenance: {
          learnedFromMessages: 2,
          lastConfirmedAt: "2026-07-30T12:44:00Z",
          sourceRef: ref("m-1099", "daniel@rdi-hub.example", "2026-07-30T12:44:00Z"),
        },
      },
      {
        factId: "f-daniel-prefers",
        kind: "prefers",
        label: "Preferred tone",
        value: "Warm and grateful.",
        provenance: { learnedFromMessages: 6, lastConfirmedAt: "2026-07-15T10:00:00Z" },
      },
      {
        factId: "f-daniel-posture",
        kind: "posture",
        label: "Agent posture",
        value: "Surface immediately; preserve context.",
        provenance: { learnedFromMessages: 4, lastConfirmedAt: "2026-07-30T12:44:00Z" },
      },
    ],
  },
  {
    personId: "p-elena",
    name: "Elena Petrova",
    role: "Customer · Active demo",
    initials: "EP",
    trustLabel: "Customer",
    narrative:
      "Elena values clear next steps and short confirmations. Xaviour keeps technical detail available, but drafts customer communication around outcomes and timing.",
    cadence: { health: "healthy", description: "Daily during the active demo." },
    facts: [
      {
        factId: "f-elena-promise",
        kind: "promise",
        label: "You promised",
        value: "Demo access confirmation tomorrow.",
        provenance: {
          learnedFromMessages: 4,
          lastConfirmedAt: "2026-07-30T08:30:00Z",
          sourceRef: ref("m-1075", "elena.petrova@bramwell.example", "2026-07-30T08:30:00Z"),
        },
      },
      {
        factId: "f-elena-prefers",
        kind: "prefers",
        label: "Preferred tone",
        value: "Clear and reassuring.",
        provenance: { learnedFromMessages: 10, lastConfirmedAt: "2026-07-27T13:10:00Z" },
      },
      {
        factId: "f-elena-posture",
        kind: "posture",
        label: "Agent posture",
        value: "Prepare next steps; avoid jargon.",
        provenance: { learnedFromMessages: 7, lastConfirmedAt: "2026-07-29T16:00:00Z" },
      },
    ],
  },
]);
