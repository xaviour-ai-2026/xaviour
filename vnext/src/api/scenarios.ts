/**
 * Decision scenarios: a small synthetic mailbox (invented people, nothing real) with one case per decision class the
 * Dock must get right — an unsolicited broadcast written like personal mail, a first-time request, an established
 * contact's open question with a prepared draft, a conversation the user already answered, an informational notice,
 * financial and security obligations, an uncertain message, a bill due soon and Tidy candidates; and (recovery
 * 2026-11-05) a customer last written to 40 days ago (outside the synced window), a sender whose Sent lookup failed,
 * cold outreach written personally, and one security notice per tier. Served by
 * `npm run web -- --scenarios` and used by tests/decisionScenarios.test.ts; built like the demo (same intake, stub model,
 * scripted readings), so every result comes from the production engine, never from this file.
 */
import { openDecision, processPending } from "../orchestrator.ts";
import { prepare } from "../shadow/intake.ts";
import type { ExtractOutput } from "../stubModel.ts";
import { SentHistory, sentLookupCandidates } from "../sentLookup.ts";
import { createSystem, sync, type Sys } from "../system.ts";
import type { Session } from "../types.ts";
import { HOUR } from "../util.ts";

export const SCENARIO_SESSION: Session = { tenantId: "t-scen", userId: "u-sam" };
export const SCENARIO_NOW = "2026-10-05T09:00:00.000Z";
const SELF = "sam@syncorp.example", GMAIL = "acc-gmail", CAL = "acc-cal", FILES = "acc-files";
const P = { iker: "iker@syncorp.example", marta: "marta@caldera-bank.example", elena: "elena.ruiz@mailbox.example", lena: "lena@trailfolk.example", pau: "pau@ferrer-logistics.example",
  nora: "nora@harbourline.example", ines: "ines@quayside.example", tom: "tom@growthly.example" };
/**
 * The stubbed read-only Sent lookup (src/sentLookup.ts): Nora was written to 40 days ago (before the 14-day window, so
 * not in the synced mail); Ines's lookup fails; everyone else was never written to. buildScenarios(now, {sentLookup}) overrides it.
 */
export const SCENARIO_SENT: Record<string, boolean | "fail"> = { [P.nora]: true, [P.ines]: "fail" };

type Category = "human" | "sent" | "notification" | "newsletter" | "promo";
export interface ScenarioMail { key: string; from: string; to?: string[]; subject: string; category: Category; hoursAgo: number; thread?: string; body?: string; reading?: Partial<ExtractOutput> }
const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const ask = (what: string, topics: ExtractOutput["asks"][number]["topics"] = []): Partial<ExtractOutput> => ({ asks: [{ topics, what, dueStated: false }] });

/** The scenario keys, in the order the tests and screenshots walk them. */
export const SCENARIO_MAIL: ScenarioMail[] = [
  // 1. Unsolicited broadcast written like personal mail (no unsubscribe header, a first name), from an organisation that
  //    otherwise only sends newsletters; the user has never written to it. Must not become "reply to Lena".
  { key: "hike-news", from: "news@trailfolk.example", subject: "Trailfolk monthly: autumn routes", category: "newsletter", hoursAgo: 240 },
  { key: "hike", from: P.lena, subject: "Saturday ridge hike: are you in?", category: "human", hoursAgo: 3,
    body: "Hi friend! Join us this Saturday for the ridge hike. Spots are limited, so sign up on the website. Can you make it?", reading: ask("Join the Saturday ridge hike") },
  // 2. A genuine first-time request from someone the user has never corresponded with.
  { key: "intro", from: P.pau, subject: "Introduction from Marta: migration project", category: "human", hoursAgo: 5,
    body: "Hi Sam, Marta Vidal suggested I contact you. We are planning a migration at Ferrer Logistics. Could we schedule a call next week?", reading: ask("Schedule a call about the migration") },
  // 3. An established customer's open question, answerable from an approved file: a draft is prepared.
  { key: "residency", from: P.marta, to: [SELF, P.iker], subject: "Data residency question CB-4471", category: "human", hoursAgo: 2, thread: "t-res",
    body: "Hi Sam, before Thursday's review could you confirm where the data is stored?" },
  // 4. The user already answered: an ask from a personal contact, then the user's reply in the same thread.
  { key: "photos-ask", from: P.elena, subject: "Photos from Sunday", category: "human", hoursAgo: 30, thread: "t-photos",
    body: "Hi Sam, could you send me the photos from Sunday?", reading: ask("Send the photos from Sunday") },
  { key: "photos-reply", from: SELF, to: [P.elena], subject: "Re: Photos from Sunday", category: "sent", hoursAgo: 20, thread: "t-photos",
    body: "Sent them through the shared album. Did they come through?", reading: ask("Confirm the photos came through") },
  // 5. Informational notice: nothing to do.
  { key: "ship", from: "no-reply@parcelhub.example", subject: "Your order has been delivered", category: "notification", hoursAgo: 22 },
  // 6. Financial and security obligations: a real-world action, never an email reply.
  { key: "payfail", from: "billing-noreply@mail.acme-cloud.example", subject: "Payment failed for your Acme Cloud subscription", category: "notification", hoursAgo: 5 },
  { key: "signin", from: "no-reply@accounts.northpeak.example", subject: "Security alert: suspicious sign-in to your Northpeak account", category: "notification", hoursAgo: 6 },
  { key: "bill", from: "billing@brightwater-energy.example", subject: "Your Brightwater bill is due in 5 days", category: "notification", hoursAgo: 8 },
  // 7. Uncertain: a teammate's message that may or may not ask something; the reading found no ask.
  { key: "roadmap", from: P.iker, subject: "Roadmap doc", category: "human", hoursAgo: 4,
    body: "I left some notes in the roadmap doc, not sure if you saw them?", reading: silent() },
  // 8. Tidy candidates.
  { key: "news", from: "news@weekly.devtools.example", subject: "This week in developer tools", category: "newsletter", hoursAgo: 10 },
  { key: "promo", from: "offers@sleepwell.example", subject: "Last chance: 30% off mattresses", category: "promo", hoursAgo: 15 },
  // 9. Recovery 2026-11-05, existing relationships: a customer the user last wrote to 40 days ago (the stubbed Sent
  //    lookup says so); the same kind of sender whose lookup failed (never "never written before"); cold outreach.
  { key: "regular", from: P.nora, subject: "Quarterly volumes for the Harbourline account", category: "human", hoursAgo: 7,
    body: "Hi Sam, could you send me the quarterly volumes before Friday?", reading: ask("Send the quarterly volumes") },
  { key: "unchecked", from: P.ines, subject: "Renewal terms for Quayside", category: "human", hoursAgo: 9,
    body: "Hi Sam, can we go through the renewal terms next week?", reading: ask("Go through the renewal terms") },
  { key: "cold", from: P.tom, subject: "Quick question about your pipeline", category: "human", hoursAgo: 11,
    body: "Hi Sam, I noticed Syncorp is growing fast. Would you be open to a 15-minute call about doubling your leads?", reading: ask("Book a call about leads") },
  // 10. Security, one notice per tier: (i) act now, (ii) was this you?, (iii) a confirmation of the user's own change.
  { key: "sec-urgent", from: "no-reply@accounts.lumen.example", subject: "Your Lumen password was changed without your permission", category: "notification", hoursAgo: 1 },
  { key: "sec-review", from: "no-reply@quill.example", subject: "New sign-in to your Quill account from an unrecognised device", category: "notification", hoursAgo: 2 },
  { key: "sec-info", from: "no-reply@orbitfiles.example", subject: "Two-factor authentication was added to your Orbit Files account", category: "notification", hoursAgo: 3 },
];

/**
 * PREVIEW ONLY, not part of SCENARIO_MAIL (the tests count those): one invented rental company's payment mail, one per
 * evidence state, added by the local server's `--payments` flag (`buildScenarios(now, { extra })`) to look at in a browser.
 */
const RENT = "no-reply@rentco.example";
export const PAYMENT_PREVIEW_MAIL: ScenarioMail[] = [
  { key: "pay-ask", from: RENT, subject: "Deposit payment instructions for booking 99", category: "notification", hoursAgo: 12 },            // requested
  { key: "pay-unknown", from: RENT, subject: "Payment for deposit #1000042 on booking #k00abc1", category: "notification", hoursAgo: 11 },   // status unknown
  { key: "pay-paid", from: RENT, subject: "Deposit received — thank you", category: "notification", hoursAgo: 10 },                          // confirmed receipt
  { key: "pay-pending", from: RENT, subject: "Your deposit payment is processing", category: "notification", hoursAgo: 9 },                  // pending
  { key: "pay-late", from: RENT, subject: "Action required: you are late returning your vehicle", category: "notification", hoursAgo: 4 },   // an unresolved act notice
  { key: "pay-ended", from: RENT, subject: "Booking ended successfully", category: "notification", hoursAgo: 2 },                            // routine
];

/** The scenario system, ready to project. Deterministic, like the demo. Returns the event id of each mail by key. */
export function buildScenarios(now = SCENARIO_NOW, opts: { sentLookup?: Record<string, boolean | "fail">; noLookup?: boolean; extra?: ScenarioMail[]; reconcile?: boolean } = {}): Sys & { scenarioIds?: Map<string, string> } {
  const sys = createSystem({ now, session: SCENARIO_SESSION, selfIdentity: SELF, accounts: [{ accountId: GMAIL, source: "gmail" }, { accountId: CAL, source: "google_calendar" }, { accountId: FILES, source: "files" }] , reconcile: opts.reconcile });
  sys.graph.add("Sam Rivera", "person", [SELF], "self", "seed");
  sys.graph.add("Iker Soto", "person", [P.iker], "my_team", "seed");
  const bank = sys.graph.add("Caldera Bank", "org", [], "customer", "seed");
  sys.graph.add("Marta Vidal", "person", [P.marta], "customer", "seed", bank.id);
  sys.graph.add("Elena Ruiz", "person", [P.elena], "personal", "seed");

  const readings = new Map<string, Partial<ExtractOutput>>();
  const real = sys.model.extract.bind(sys.model);
  sys.model.extract = ((text: string, tokens: Parameters<typeof real>[1]) => {
    const hit = [...readings].find(([marker]) => text.includes(marker))?.[1];
    return hit ? { ...silent(), ...hit } : real(text, tokens);
  }) as typeof sys.model.extract;
  const ids = new Map<string, string>();
  for (const m of [...SCENARIO_MAIL, ...(opts.extra ?? [])]) {   // `extra`: mail a test adds to the standing scenarios
    const marker = `ZXSCEN-${m.key}.`;
    sys.provider.put({ objectId: `scen-${m.key}`, source: "gmail", accountId: GMAIL, containerId: m.thread ?? `t-${m.key}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [SELF])],
      title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: new Date(Date.parse(now) - m.hoursAgo * HOUR).toISOString() });
    const e = sys.provider.toEvent(`scen-${m.key}`);
    prepare(sys, e, m.category);
    const r = sys.log.ingest(e);
    if (r.status === "accepted") ids.set(m.key, r.event.id);
    if (m.reading) readings.set(marker, m.reading);
  }
  // Context for the residency question: tomorrow's review and the approved residency note (cleared for customers).
  sys.provider.put({ objectId: "scen-cal-review", source: "google_calendar", accountId: CAL, containerId: "scen-cal-review", kind: "calendar_event", author: SELF, participants: [SELF, P.marta, P.iker],
    title: "Caldera review CB-4471", body: "", startsAt: new Date(Date.parse(now) + 26 * HOUR).toISOString(), occurredAt: new Date(Date.parse(now) - 2 * HOUR).toISOString() });
  sys.provider.put({ objectId: "scen-file-res", source: "files", accountId: FILES, containerId: "scen-file-res", kind: "file", author: P.iker, participants: [P.iker], title: "Residency note CB-4471",
    audience: "external_ok", body: "Approved for customers. Data is stored in Frankfurt (EU).", occurredAt: new Date(Date.parse(now) - 90 * 60_000).toISOString() });
  // The Sent lookup cache, filled exactly as an ingest run's lookup would fill it with the stub (same candidates;
  // a failure stores nothing), before any turn reads it. `noLookup`: a build without the lookup (as before 0022).
  if (!opts.noLookup) {
    sys.sentHistory = new SentHistory();
    const answers = opts.sentLookup ?? SCENARIO_SENT;
    for (const address of sentLookupCandidates(sys)) {
      const a = answers[address] ?? false;
      if (a !== "fail") sys.sentHistory.set({ address, wrote: a, checkedAt: now });
    }
  }
  sync(sys); processPending(sys);
  openDecision(sys, sys.correlator.situationOf(ids.get("residency")!)!);
  return Object.assign(sys, { scenarioIds: ids });
}
