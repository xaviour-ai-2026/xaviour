/**
 * Film fixtures for the People and Tidy scenes — fictional, schema-validated.
 * Kept separate from fixtures.ts so each scene file pulls only what it stages.
 */
import { PersonSchema, type Person, TidyPlanSchema, type TidyPlan } from "@xaviour/core/schemas";

const ref = (id: string, sender: string, at: string) => ({
  providerMessageId: id,
  providerConversationId: `${id}-thread`,
  sender,
  receivedAt: at,
});

/** People scene — one relationship with full context, so the detail view is rich. */
export const filmPerson: Person = PersonSchema.parse({
  personId: "fp-amara",
  name: "Amara Osei",
  role: "Partner · Brightline Ventures",
  initials: "AO",
  kind: "person",
  company: "Brightline Ventures",
  email: "amara@brightline.example",
  trustLabel: "Trusted",
  narrative:
    "Amara replies quickly and expects the same. Threads with her resolve fastest when you answer with one clear option.",
  cadence: { health: "healthy", description: "Steady weekly rhythm around the partner call." },
  messageCount: 34,
  repliedThreads: 12,
  strength: 86,
  lastSeenAt: "2026-08-21T16:40:00Z",
  topics: ["Partner call", "Term sheet", "October board"],
  openState: "waiting",
  favourite: true,
  shelves: ["frequent", "waiting_on"],
  facts: [
    {
      factId: "ff-amara-thread",
      kind: "context",
      label: "Latest thread",
      value: "Partner call — Thursday 09:30 confirmed.",
      provenance: { learnedFromMessages: 9, lastConfirmedAt: "2026-08-21T16:40:00Z", sourceRef: ref("fm-301", "amara@brightline.example", "2026-08-21T16:40:00Z") },
    },
    {
      factId: "ff-amara-owes",
      kind: "owes",
      label: "Owes you",
      value: "Term-sheet comments, promised after the partner call.",
      provenance: { learnedFromMessages: 4, lastConfirmedAt: "2026-08-20T11:05:00Z" },
    },
    {
      factId: "ff-amara-prefers",
      kind: "prefers",
      label: "Preferred tone",
      value: "Direct, one question at a time.",
      provenance: { learnedFromMessages: 15, lastConfirmedAt: "2026-08-12T09:00:00Z" },
    },
  ],
});

/** The quiet supporting row under the detail — three more relationships. */
export const filmPeopleRow: Person[] = [
  { name: "Northstar Legal", role: "Outside counsel", initials: "NL", state: "Waiting on them", meta: "Revised agreement · watched" },
  { name: "Lena Fischer", role: "Chief of staff", initials: "LF", state: "Healthy cadence", meta: "Offsite venue · this week" },
  { name: "Tomas Ried", role: "Design partner", initials: "TR", state: "Cooling — worth a nudge", meta: "Quiet for 6 days" },
].map((p, i) =>
  PersonSchema.parse({
    personId: `fp-row-${i}`,
    name: p.name,
    role: p.role,
    initials: p.initials,
    trustLabel: "Known",
    narrative: p.meta,
    cadence: { health: i === 2 ? "cooling" : "healthy", description: p.meta },
    facts: [],
    openState: i === 0 ? "waiting" : i === 2 ? "attention" : "none",
  }),
);

/** Extra display strings PersonSchema doesn't carry (film caption layer only). */
export const FILM_PEOPLE_META = [
  "Revised agreement · being watched",
  "Offsite venue · decision this week",
  "Quiet for 6 days · nudge prepared",
];

/** Tidy scene — the plan the card works through on camera. */
export const filmTidyPlan: TidyPlan = TidyPlanSchema.parse({
  itemsUnderstood: 87,
  safeToTidy: 59,
  items: [
    { tidyId: "ft-newsletters", title: "Archive 34 newsletters and digests", detail: "Read already, repeated, or low-value updates.", status: "safe", glyph: "▣", tone: "green", done: false },
    { tidyId: "ft-receipts", title: "File 18 receipts and confirmations", detail: "Kept, labelled, out of your way — findable in seconds.", status: "safe", glyph: "▤", tone: "blue", done: false },
    { tidyId: "ft-cc", title: "Mute 7 CC storms", detail: "Threads where nothing is asked of you.", status: "safe", glyph: "⌁", tone: "amber", done: false },
    { tidyId: "ft-promises", title: "Track 4 promises quietly", detail: "Surfaced only when silence becomes actionable.", status: "watching", glyph: "◉", tone: "violet", done: false },
    { tidyId: "ft-ambiguous", title: "2 items need your nod", detail: "Might matter — Xaviour won't guess on these.", status: "review", glyph: "◈", tone: "gray", done: false },
  ],
});
