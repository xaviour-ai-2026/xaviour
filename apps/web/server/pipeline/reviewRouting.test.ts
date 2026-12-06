/**
 * Review vs Tidy routing (2026-09-06): obvious marketing from automated senders is HIGH safe
 * noise even without a List-Unsubscribe header or a keyword subject; genuine ambiguity stays
 * uncertain (Review); consequential commercial notices (renewal, charge, deadline, price
 * change) are actionable — never noise, never a settled record — and are indexed/classified
 * as renewal signals.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageMetadata } from "../google/gmail";
import { decide, type Context } from "./decision";
import { classifyMetadata } from "./indexer";
import { RuleBasedAIProvider } from "../ai/RuleBasedAIProvider";

const NOW = Date.now();
const daysAgo = (d: number) => new Date(NOW - d * 864e5).toISOString();
const meta = (p: Partial<MessageMetadata> & { id: string; fromEmail: string; subject: string; receivedAt: string }): MessageMetadata => ({
  threadId: `t-${p.id}`, fromName: "", inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: false, isFromNoReply: false, labelIds: [], ...p,
});
const ctx = (over: Partial<Context> = {}): Context => ({ myThreads: new Set(), sentToDomains: new Set(), senderCount: 0, profile: undefined, ...over });

test("obvious marketing from hello@ brand, Gmail Promotions, keyword-free subject → HIGH safe_noise (was Review)", () => {
  const m = meta({ id: "a1", fromEmail: "hello@nordicbiolabs.example", fromName: "Nordic Biolabs", subject: "Meet the serum your scalp has been waiting for", receivedAt: daysAgo(9), labelIds: ["CATEGORY_PROMOTIONS", "IMPORTANT"] });
  const d = decide(m, "safe_noise", ctx({ senderCount: 6 }));
  assert.equal(d.confidence, "high");
  assert.equal(d.destination, "safe_noise");
});

test("marketing wording from a service mailbox without bulk headers or categories → HIGH safe_noise", () => {
  const m = meta({ id: "a2", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "New arrivals just landed — 20% off this week", receivedAt: daysAgo(3) });
  const d = decide(m, "safe_noise", ctx({ senderCount: 2 }));
  assert.equal(d.confidence, "high");
});

test("genuine ambiguity: unknown person-like sender, no purpose, no bulk evidence → uncertain (Review)", () => {
  const m = meta({ id: "b1", fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Following up", receivedAt: daysAgo(4) });
  const d = decide(m, "safe_noise", ctx({ senderCount: 1 }));
  assert.notEqual(d.confidence, "high");
  assert.ok(d.confidence === "uncertain" || d.confidence === "protected");
});

test("known relationship keeps a promotional-looking mail out of HIGH (still opposed)", () => {
  const m = meta({ id: "b2", fromEmail: "team@partnerco.example", fromName: "PartnerCo", subject: "New arrivals just landed — 20% off this week", receivedAt: daysAgo(3), hasListUnsubscribe: true });
  const d = decide(m, "safe_noise", ctx({ senderCount: 2, sentToDomains: new Set(["partnerco.example"]) }));
  // team@ is an automated mailbox, so "known" does not apply; a person mailbox at the same domain would.
  const person = meta({ id: "b3", fromEmail: "anna@partnerco.example", fromName: "Anna Berg", subject: "Special offer for you — 20% off", receivedAt: daysAgo(3) });
  const dp = decide(person, "safe_noise", ctx({ senderCount: 2, sentToDomains: new Set(["partnerco.example"]) }));
  assert.equal(d.confidence, "high");
  assert.notEqual(dp.confidence, "high");
});

test("consequential commercial notices are actionable — never noise, never a record", () => {
  const cases = [
    "Your subscription renews on 12 September",
    "Your free trial ends in 3 days",
    "Upcoming charge: €39.99 on 15 Sep",
    "Price increase: changes to your broadband plan",
    "Cancel by Friday to avoid the next payment",
    "Your quote expires tomorrow",
  ];
  for (const subject of cases) {
    const m = meta({ id: `c-${subject.length}`, fromEmail: "billing@service.example", fromName: "Service", subject, receivedAt: daysAgo(1), isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] });
    const noise = decide(m, "safe_noise", ctx({ senderCount: 8 }));
    const ref = decide(m, "reference", ctx({ senderCount: 8 }));
    assert.equal(noise.confidence, "actionable", subject);
    assert.equal(ref.confidence, "actionable", subject);
    assert.equal(classifyMetadata(m), "commercial", subject);
  }
});

test("marketing bait with 'offer ends' stays marketing, not a commercial signal", () => {
  const m = meta({ id: "d1", fromEmail: "offers@shop.example", fromName: "Shop", subject: "Offer ends tonight — 50% off everything", receivedAt: daysAgo(2), hasListUnsubscribe: true, labelIds: ["CATEGORY_PROMOTIONS"] });
  assert.equal(decide(m, "safe_noise", ctx({ senderCount: 12 })).confidence, "high");
  assert.equal(classifyMetadata(m), "promo");
});

test("body classifier emits signal_renewal for a renewal notice and keeps a promo as promo", async () => {
  const ai = new RuleBasedAIProvider();
  const base = { threadId: "t", from: { name: "Service", email: "billing@service.example" }, to: [], receivedAt: daysAgo(1), snippet: "", isSentByMe: false, isFromNoReply: true, hasListUnsubscribe: false };
  const [r, p] = await ai.classify([
    { ...base, id: "x1", subject: "Your subscription renews on 12 September", bodyText: "Your plan will renew automatically." },
    { ...base, id: "x2", subject: "Flash sale — 40% off", bodyText: "Don't miss it.", hasListUnsubscribe: true },
  ] as never);
  assert.equal(r!.category, "signal_renewal");
  assert.equal(p!.category, "promo");
});

test("a renewal surfaces as a Live Now signal with timing and amount — 'Renewal · in 3 days · €219' — never as noise", async (t) => {
  const { buildSignals } = await import("./buildSnapshot");
  const label = (dateWord: string, receivedAt: string) => {
    const msg = { id: "r1", threadId: "t-r1", from: { name: "Lingotrail", email: "billing@lingotrail.example" }, to: [], subject: `Your subscription renews on ${dateWord}`, snippet: "", bodyText: `Your plan renews automatically on ${dateWord} for €219.`, receivedAt, labelIds: [], hasListUnsubscribe: false, isFromNoReply: true, isSentByMe: false };
    const cls = { messageId: "r1", category: "signal_renewal", confidence: 90, reasons: ["renewal"], extracted: { commercial: "renews on" } };
    const [sig] = buildSignals([{ msg, cls }] as never);
    if (sig) assert.equal(sig.kind, "renewal");
    return sig?.typeLabel; // undefined = no live signal
  };
  // Calendar days in the USER's day (app timezone), whatever the hour or the server's timezone: the
  // clock is pinned and both zones switched, so this can never pass or fail on the wall clock (it
  // used to fail every morning). Production runs the container in UTC with the app zone set.
  const { zonedToUtc } = await import("../time/appTimezone");
  const before = { tz: process.env.TZ, app: process.env.XAVIOUR_TIMEZONE };
  t.mock.timers.enable({ apis: ["Date"] });
  try {
    for (const zone of ["UTC", "Europe/Dublin", "America/New_York", "Asia/Tokyo", "Pacific/Auckland"]) {
      for (const server of ["UTC", zone]) {
        process.env.TZ = server;
        process.env.XAVIOUR_TIMEZONE = zone;
        for (const [h, m] of [[0, 30], [9, 0], [15, 0], [20, 0], [23, 30]] as const) {
          const now = zonedToUtc(2026, 10, 5, h, m, zone); // 5 Oct 2026 at h:m in the user's zone
          t.mock.timers.setTime(now);
          const at = `user ${zone} / server ${server}, 5 Oct ${h}:${String(m).padStart(2, "0")}`;
          assert.equal(label("8 October 2026", new Date(now).toISOString()), "Renewal · in 3 days · €219", at);
          // Unchanged here and out of scope: dates are parsed in the server's calendar, so with the
          // container on UTC a same-day renewal stops being live at 23:59 UTC (19:59 in New York).
          const parsedDayOver = now > new Date(2026, 9, 5, 23, 59).getTime();
          assert.equal(label("5 October 2026", new Date(now).toISOString()), parsedDayOver ? undefined : "Renewal · today · €219", at);
        }
      }
    }
  } finally {
    for (const [key, value] of [["TZ", before.tz], ["XAVIOUR_TIMEZONE", before.app]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    t.mock.timers.reset();
  }
});

/* ── Grouping safety (2026-09-06): sender + lane + semantic class, never sender alone ── */
import { PendingQueue, groupPending, pendingGroupOf, type PendingDecision } from "./pendingDecisions";
import { PreferenceStore } from "./preferences";

const memStore = <T>() => { let v: T | null = null; return { load: async () => v, save: async (x: T) => { v = x; } }; };
const pend = (id: string, subject: string, lane: "safe_noise" | "reference" = "safe_noise"): Omit<PendingDecision, "pendingId" | "createdAt"> => {
  const m = meta({ id, fromEmail: "hello@brand.example", fromName: "Brand", subject, receivedAt: daysAgo(2), isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] });
  return { messageId: id, threadId: `t-${id}`, sender: "Brand", fromEmail: m.fromEmail, subject, receivedAt: m.receivedAt, lane, decision: decide(m, lane, ctx({ senderCount: 4 })) };
};

test("grouping 1: same sender + two marketing emails → one group", () => {
  const items = [pend("g1", "Introducing our autumn collection"), pend("g2", "New arrivals — spring edit")].map((p, i) => ({ ...p, pendingId: `pend-g${i}`, createdAt: daysAgo(0) }));
  assert.equal(items[0]!.decision.semantic.intent, "marketing");
  assert.equal(groupPending(items).length, 1);
  assert.equal(groupPending(items)[0]!.count, 2);
});

test("grouping 2: same sender + marketing + renewal → NOT grouped together", () => {
  const items = [pend("h1", "Introducing our autumn collection"), pend("h2", "Your subscription renews on 12 September")].map((p, i) => ({ ...p, pendingId: `pend-h${i}`, createdAt: daysAgo(0) }));
  assert.equal(items[1]!.decision.semantic.intent, "action_required");
  const groups = groupPending(items);
  assert.equal(groups.length, 2);
  assert.equal(pendingGroupOf(items, items[0]!).length, 1);
});

test("grouping 3: 'Not useful' on the marketing group leaves renewal / payment / security items open", async () => {
  const q = new PendingQueue(memStore<PendingDecision[]>(), []);
  q.addPending([
    pend("k1", "Introducing our autumn collection"), pend("k2", "New arrivals — spring edit"),
    pend("k3", "Your subscription renews on 12 September"), pend("k4", "Payment due: invoice 4471"), pend("k5", "Security alert: new sign-in to your account"),
  ]);
  const head = q.listOpen().find((p) => p.messageId === "k1")!;
  for (const p of pendingGroupOf(q.listOpen(), head)) q.resolve(p.pendingId, "auto_file");
  const open = q.listOpen().map((p) => p.messageId).sort();
  assert.deepEqual(open, ["k3", "k4", "k5"]);
});

test("grouping 4: a learned sender 'safe_noise' rule never lifts protected / actionable / security mail into Tidy HIGH", () => {
  const prefs = new PreferenceStore(memStore(), []);
  prefs.addRule({ target: { kind: "sender", value: "hello@brand.example" }, verdict: "safe_noise", reason: "not useful", source: "review_learn_confirmed" });
  const c = ctx({ senderCount: 4, prefs });
  const mk = (id: string, subject: string) => meta({ id, fromEmail: "hello@brand.example", fromName: "Brand", subject, receivedAt: daysAgo(2), isFromNoReply: true, labelIds: ["CATEGORY_UPDATES"] });
  assert.equal(decide(mk("p1", "Introducing our autumn collection"), "safe_noise", c).confidence, "high"); // the rule does its job
  assert.equal(decide(mk("p2", "Your subscription renews on 12 September"), "safe_noise", c).confidence, "actionable");
  assert.ok(["actionable", "protected"].includes(decide(mk("p3", "Payment due: invoice 4471"), "safe_noise", c).confidence)); // finance-sector guardrail wins first — still never HIGH
  assert.equal(decide(mk("p4", "Security alert: new sign-in to your account"), "safe_noise", c).confidence, "protected");
  const bank = meta({ id: "p5", fromEmail: "hello@brand.example", fromName: "Brand", subject: "Your statement is ready", receivedAt: daysAgo(2), isFromNoReply: true });
  assert.equal(decide(bank, "safe_noise", c).confidence, "protected"); // finance sector guardrail still wins over the rule
});
