/**
 * Synthetic demo canvas for the local web client and the projection contract tests. Every person, company, address,
 * subject and body here is invented. It reaches every section and owner through the real pipeline: mail is put on the
 * fake provider, classified by the same intake as live mail (src/shadow/intake.ts), read by the stub model, and
 * turned into Situations by the orchestrator. Body evidence is added as closed claims, as the 3A-C readers would store it.
 * Nothing in it touches a network, a database or a mailbox.
 */
import { openDecision, processPending } from "../orchestrator.ts";
import { decide } from "../decisionApi.ts";
import type { EvidenceItem } from "../evidence.ts";
import { prepare } from "../shadow/intake.ts";
import type { ExtractOutput } from "../stubModel.ts";
import { createSystem, sync, type Sys } from "../system.ts";
import type { Session } from "../types.ts";
import { HOUR } from "../util.ts";

export const DEMO_SESSION: Session = { tenantId: "t-demo", userId: "u-sam" };
export const DEMO_NOW = "2026-10-05T09:00:00.000Z";
export const DEMO = {
  self: "sam@syncorp.example", alt: "sam.rivera@syncorp-labs.example", iker: "iker@syncorp.example", marta: "marta@caldera-bank.example",
  noor: "noor@lumen-studio.example", gmail: "acc-gmail", cal: "acc-cal", files: "acc-files",
};

type Category = "human" | "sent" | "notification" | "newsletter" | "promo";
interface DemoMail { key: string; from: string; to?: string[]; subject: string; category: Category; hoursAgo: number; thread?: string; body?: string; reading?: Partial<ExtractOutput> | "unreadable"; notInSent?: boolean }

const silent = (): ExtractOutput => ({ asks: [], commitments: [], facts: [], answers: [], partyClaims: [] });
const ask = (what: string, topics: ExtractOutput["asks"][number]["topics"] = []): Partial<ExtractOutput> => ({ asks: [{ topics, what, dueStated: false }] });

const MAIL: DemoMail[] = [
  // Today · the user owns the next move, and a reply is prepared.
  { key: "residency", from: DEMO.marta, to: [DEMO.self, DEMO.iker], subject: "Data residency question CB-4471", category: "human", hoursAgo: 2, thread: "t-res",
    body: "Hi Sam, before Thursday's review could you confirm where the data is stored?" },
  // Today · a consequential notice that needs action.
  { key: "payfail", from: "billing-noreply@mail.acme-cloud.example", subject: "Payment failed for your Acme Cloud subscription", category: "notification", hoursAgo: 5 },
  // Today · Live Now: the domain expires tonight (a CONFIRMED deadline, added below).
  { key: "domain", from: "no-reply@registrar.example", subject: "Your domain syncorp-labs.example is expiring today", category: "notification", hoursAgo: 3 },
  // Today · must know, nothing to decide.
  { key: "signin", from: "no-reply@accounts.northpeak.example", subject: "Security alert: suspicious sign-in to your Northpeak account", category: "notification", hoursAgo: 6 },
  { key: "budget", from: "budgets@costalerts.acme-cloud.example", subject: "Cloud Budgets: Account •••• has a budget exceeding your alert threshold", category: "notification", hoursAgo: 20 },
  // Decide · later mail suggests a failed payment is settled: the user confirms.
  { key: "inv-fail", from: "billing-noreply@mail.harbor-tools.example", subject: "Harbor Tools: Payment was declined for syncorp.example", category: "notification", hoursAgo: 30 },
  { key: "inv-paid", from: "billing-noreply@mail.harbor-tools.example", subject: "Harbor Tools: We've received your payment for syncorp.example", category: "notification", hoursAgo: 4 },
  // Decide · Xaviour could not read it.
  { key: "lumen", from: DEMO.noor, subject: "Invoice LS-2210 for the studio work", category: "human", hoursAgo: 1, reading: "unreadable" },
  // Decide · it carries the user's second address, and no connected mailbox shows it was sent.
  { key: "outreach", from: DEMO.alt, to: ["editor@dailypost.example"], subject: "A fifteen-minute demo next week?", category: "human", hoursAgo: 26,
    body: "Hello, could we meet for a fifteen minute demo next week?", reading: ask("Meet for a demo") },
  // Waiting · the user asked someone (their own Sent mail).
  { key: "figures", from: DEMO.self, to: [DEMO.iker], subject: "Q3 figures for the board pack", category: "sent", hoursAgo: 48,
    body: "Iker, could you send the Q3 figures?", reading: ask("Send the Q3 figures") },
  // Waiting · set aside by the user (deferred below).
  { key: "offsite", from: DEMO.iker, to: [DEMO.self], subject: "Offsite venue options", category: "human", hoursAgo: 40, body: "Sam, can you pick a venue for the offsite?", reading: ask("Pick a venue") },
  // Tidy · routine.
  { key: "news1", from: "news@weekly.devtools.example", subject: "This week in developer tools", category: "newsletter", hoursAgo: 10 },
  { key: "news2", from: "hello@designdigest.example", subject: "Design Digest #212", category: "newsletter", hoursAgo: 28 },
  { key: "ship", from: "no-reply@parcelhub.example", subject: "Your order has been delivered", category: "notification", hoursAgo: 22 },
  { key: "promo", from: "offers@sleepwell.example", subject: "Last chance: 30% off mattresses", category: "promo", hoursAgo: 15 },
  { key: "own", from: DEMO.self, to: ["notes@syncorp.example"], subject: "Notes from the planning call", category: "sent", hoursAgo: 7, body: "Notes from today." },
];

/** A CONFIRMED claim: both readers agreed on it (what a 3A-C evidence pass stores; no body, reference or amount). */
function confirmedDeadline(sys: Sys, eventId: string, day: string): EvidenceItem {
  return { id: `ev-demo-${eventId}`, tenantId: sys.session.tenantId, eventId, kind: "evidence", derivedBy: "evidence@1", confidence: 0.9, subject: `event:${eventId}`,
    predicate: "deadline", value: day, readings: { deterministic: day, model: day }, basis: "both", claimStatus: "CONFIRMED", sourceIds: [eventId], observedAt: sys.log.get(eventId).occurredAt, readAt: "demo-read-1" };
}

/** The demo system, ready to project. Deterministic: same ids and the same canvas on every run. */
export function buildDemo(now = DEMO_NOW): Sys {
  const sys = createSystem({ now, session: DEMO_SESSION, selfIdentity: DEMO.self, accounts: [{ accountId: DEMO.gmail, source: "gmail" }, { accountId: DEMO.cal, source: "google_calendar" }, { accountId: DEMO.files, source: "files" }] });
  const self = sys.graph.add("Sam Rivera", "person", [DEMO.self], "self", "seed");
  sys.graph.addIdentity(self.id, DEMO.alt, "user_confirmed");
  sys.graph.add("Iker Soto", "person", [DEMO.iker], "my_team", "seed");
  const bank = sys.graph.add("Caldera Bank", "org", [], "customer", "seed");
  sys.graph.add("Marta Vidal", "person", [DEMO.marta], "customer", "seed", bank.id);
  sys.graph.add("Noor Haddad", "person", [DEMO.noor], "unknown_external", "seed");

  const readings = new Map<string, Partial<ExtractOutput> | "unreadable">();
  const real = sys.model.extract.bind(sys.model);
  // Scripted readings by marker; a person's mail with no script is read by the stub's keyword table.
  sys.model.extract = ((text: string, tokens: Parameters<typeof real>[1]) => {
    const hit = [...readings].find(([marker]) => text.includes(marker))?.[1];
    if (hit === "unreadable") return { failed: "timeout" };
    return hit ? { ...silent(), ...hit } : real(text, tokens);
  }) as typeof sys.model.extract;
  const ids = new Map<string, string>();
  for (const m of MAIL) {
    const marker = `ZXDEMO-${m.key}.`;
    sys.provider.put({ objectId: `demo-${m.key}`, source: "gmail", accountId: DEMO.gmail, containerId: m.thread ?? `t-${m.key}`, kind: "message", author: m.from, participants: [m.from, ...(m.to ?? [DEMO.self])],
      title: m.subject, body: `${m.body ?? "Automated message."} ${marker}`, occurredAt: new Date(Date.parse(now) - m.hoursAgo * HOUR).toISOString() });
    const e = sys.provider.toEvent(`demo-${m.key}`);
    if (m.notInSent) e.type = "message.received";
    prepare(sys, e, m.category);
    const r = sys.log.ingest(e);
    if (r.status === "accepted") ids.set(m.key, r.event.id);
    if (m.reading) readings.set(marker, m.reading);
  }
  // Tomorrow's meeting, from the connected calendar: context for the residency question.
  sys.provider.put({ objectId: "demo-cal-review", source: "google_calendar", accountId: DEMO.cal, containerId: "demo-cal-review", kind: "calendar_event", author: DEMO.self, participants: [DEMO.self, DEMO.marta, DEMO.iker],
    title: "Caldera review CB-4471", body: "", startsAt: new Date(Date.parse(now) + 26 * HOUR).toISOString(), occurredAt: new Date(Date.parse(now) - 2 * HOUR).toISOString() });
  // The approved residency note the reply is prepared from (a shared file, cleared for customers).
  sys.provider.put({ objectId: "demo-file-res", source: "files", accountId: DEMO.files, containerId: "demo-file-res", kind: "file", author: DEMO.iker, participants: [DEMO.iker], title: "Residency note CB-4471",
    audience: "external_ok", body: "Approved for customers. Data is stored in Frankfurt (EU).", occurredAt: new Date(Date.parse(now) - 90 * 60_000).toISOString() });
  sync(sys); processPending(sys);

  // The domain's expiry, read from its body by both readers.
  const domain = ids.get("domain")!;
  sys.evidence.set(domain, [confirmedDeadline(sys, domain, now.slice(0, 10))]);
  // Prepare the reply the user opens first (on-demand drafting, as when a decision is opened).
  const residency = sys.correlator.situationOf(ids.get("residency")!)!;
  openDecision(sys, residency);
  // The user set the offsite question aside until Thursday.
  const offsite = sys.correlator.situationOf(ids.get("offsite")!)!;
  decide(sys, DEMO_SESSION, { kind: "defer", situationId: offsite, until: new Date(Date.parse(now) + 3 * 24 * HOUR).toISOString() });
  return sys;
}
