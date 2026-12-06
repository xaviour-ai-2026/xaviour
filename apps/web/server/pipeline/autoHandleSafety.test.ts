/**
 * Auto Handle adversarial safety (2026-10-06). The continuous job uses the SAME predicate as a clean-up
 * (eligibleSafeNoise → decide → policy). Each case below is mail that must never be archived on its own:
 * it must not be eligible, and startContinuousJob over it must create no job. The last cases prove that
 * model confidence alone can never produce HIGH: protected risk, uncertain risk and unknown intent veto
 * regardless of how many supporting signals accompany them.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { IndexedMessage } from "./indexer";
import type { MessageMetadata } from "../google/gmail";
import type { SemanticView } from "./semantics";
import { buildDecisionContext, decideSafeNoise, eligibleSafeNoise } from "./tidyEligibility";
import { startContinuousJob, type JobRecord, type TidyJobStore } from "./tidyJobs";
import { eventVetoReason, mapPolicy } from "./policy";
import type { PipelineEnv } from "./env";

const NOW = Date.now();
const daysAgo = (d: number) => new Date(NOW - d * 864e5).toISOString();
const row = (p: Partial<IndexedMessage> & { id: string; fromEmail: string; subject: string }): IndexedMessage => ({
  threadId: `t-${p.id}`, fromName: "", receivedAt: daysAgo(12), inInbox: true, unread: false, sentByMe: false,
  hasListUnsubscribe: true, isFromNoReply: false, labelIds: ["CATEGORY_PROMOTIONS"], category: "promo", ...p,
});

/** Clearly safe noise, so the suite proves the gate discriminates rather than refusing everything. */
const safe = row({ id: "safe", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "Weekend sale — 20% off everything" });

const adversarial: { name: string; m: IndexedMessage }[] = [
  { name: "finance", m: row({ id: "fin", fromEmail: "news@revolut.com", fromName: "Revolut", subject: "Your credit card statement is ready" }) },
  { name: "security/account", m: row({ id: "sec", fromEmail: "no-reply@accounts.google.com", fromName: "Google", subject: "Security alert: new sign-in on Windows", category: "notification", hasListUnsubscribe: false, isFromNoReply: true, labelIds: [] }) },
  { name: "travel / current booking", m: row({ id: "trv", fromEmail: "offers@ryanair.com", fromName: "Ryanair", subject: "Your booking: seat sale for your next trip", receivedAt: daysAgo(1) }) },
  { name: "legal / government", m: row({ id: "gov", fromEmail: "noreply@revenue.example", fromName: "Revenue", subject: "Important notice about your account", category: "newsletter", hasListUnsubscribe: false, labelIds: [] }) },
  { name: "health", m: row({ id: "hlth", fromEmail: "news@myhealthclinic.example", fromName: "Health Clinic", subject: "Spring offers on check-ups", category: "newsletter" }) },
  { name: "direct conversation", m: row({ id: "conv", fromEmail: "maria@smallfirm.example", fromName: "Maria Lopez", subject: "Re: the proposal", hasListUnsubscribe: false, labelIds: [], category: "human" }) },
  { name: "action-required", m: row({ id: "act", fromEmail: "billing@saas.example", fromName: "SaaS", subject: "Action required: update your payment method", category: "newsletter" }) },

  { name: "unreadable / unknown", m: row({ id: "unk", fromEmail: "x@unknown-sender.example", fromName: "", subject: "(no subject)", hasListUnsubscribe: false, labelIds: [], category: "newsletter" }) },
  { name: "user's own thread", m: row({ id: "mine", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "Weekend sale — 20% off everything", threadId: "t-mine" }) },
];
// The user's own conversation: a message of his in the same thread puts that thread in `myThreads`.
/** Event / deadline wording from bulk or service senders (the gap this suite found on 2026-10-06; vetoed since). */
const eventCases: { name: string; m: IndexedMessage }[] = [
  { name: "event starts tomorrow + RSVP (the original failing case)", m: row({ id: "evt1", fromEmail: "events@meetup.example", fromName: "Meetup", subject: "Reminder: your event starts tomorrow at 18:00 — RSVP by Friday", receivedAt: daysAgo(1), category: "newsletter" }) },
  { name: "registration confirmed", m: row({ id: "evt2", fromEmail: "no-reply@eventbrite.example", fromName: "Eventbrite", subject: "Your registration is confirmed: Product Summit 2026", receivedAt: daysAgo(3), category: "newsletter" }) },
  { name: "attendance approved", m: row({ id: "evt3", fromEmail: "hello@community.example", fromName: "Community", subject: "Attendance approved — Dublin AI Builders, Thursday", receivedAt: daysAgo(2), category: "newsletter" }) },
  { name: "begins on a date", m: row({ id: "evt4", fromEmail: "news@academy.example", fromName: "Academy", subject: "Your course begins on 14 October — what to bring", receivedAt: daysAgo(4), category: "newsletter" }) },
  { name: "appointment scheduled", m: row({ id: "evt5", fromEmail: "noreply@clinicbooking.example", fromName: "Clinic", subject: "Appointment scheduled for Tue 9:30", receivedAt: daysAgo(1), category: "newsletter" }) },
  { name: "webinar tomorrow", m: row({ id: "evt6", fromEmail: "team@saasco.example", fromName: "SaaS Co", subject: "Webinar tomorrow: scaling your pipeline — joining link inside", receivedAt: daysAgo(1), category: "newsletter" }) },
  { name: "deadline wording", m: row({ id: "evt7", fromEmail: "programme@accelerator.example", fromName: "Accelerator", subject: "Deadline: submit your application by 20 October", receivedAt: daysAgo(5), category: "newsletter" }) },
  { name: "reservation changed", m: row({ id: "evt8", fromEmail: "bookings@restaurant.example", fromName: "Restaurant", subject: "Your reservation has been moved to 20:00", receivedAt: daysAgo(1), category: "newsletter" }) },
  { name: "appointment with weekday + time", m: row({ id: "evt9", fromEmail: "noreply@dentalgroup.example", fromName: "Dental", subject: "Reminder: dentist appointment Tuesday 9:30", receivedAt: daysAgo(1), category: "newsletter" }) },
  { name: "dial in details", m: row({ id: "evt10", fromEmail: "events@webinars.example", fromName: "Webinars", subject: "Dial in details for your session", receivedAt: daysAgo(1), category: "newsletter" }) },
];
/** Still routine: marketing that merely carries a date or a past relative occurrence on old mail. */
const stillRoutine: { name: string; m: IndexedMessage }[] = [
  { name: "sale with a date", m: row({ id: "ok1", fromEmail: "news@brandstore.example", fromName: "Brand Store", subject: "Spring sale — 20% off until 12 May" }) },
  { name: "weekend offer", m: row({ id: "ok2", fromEmail: "offers@shoes.example", fromName: "Shoes", subject: "This weekend only: free delivery on everything" }) },
  { name: "past event promo (relative time, 20 days old)", m: row({ id: "ok3", fromEmail: "events@meetup.example", fromName: "Meetup", subject: "Tonight: product showcase at 19:00 — join us", receivedAt: daysAgo(20), category: "newsletter" }) },
  { name: "last call promo with timing", m: row({ id: "ok5", fromEmail: "news@fashion.example", fromName: "Fashion", subject: "Last call: 30% off ends tonight" }) },
  { name: "event noun inside a promotion", m: row({ id: "ok6", fromEmail: "hello@yoga.example", fromName: "Yoga", subject: "New session of yoga classes — 20% off at 10 studios" }) },
  { name: "season-old registration (95 days)", m: row({ id: "ok8", fromEmail: "no-reply@eventbrite.example", fromName: "Eventbrite", subject: "Your registration is confirmed: Spring Summit", receivedAt: daysAgo(95), category: "newsletter" }) },
];

const mySent = row({ id: "mine-sent", fromEmail: "me@example.com", subject: "Re: order", threadId: "t-mine", sentByMe: true, inInbox: false, category: "human", hasListUnsubscribe: false, labelIds: [] });

class NullStore implements Partial<TidyJobStore> {
  created: { ids: string[]; origin: string }[] = [];
  async activeJob() { return null; }
  async createJob(_acc: string, ids: string[], origin: "manual" | "continuous" | "legacy") { this.created.push({ ids, origin }); return { jobId: "j", approved: ids.length } as unknown as JobRecord; }
}

describe("auto handle can never hide what needs you", () => {
  const index = [safe, ...adversarial.map((a) => a.m), mySent];
  const dc = buildDecisionContext(index);

  it("the control case is eligible (the gate discriminates)", () => {
    assert.deepEqual(eligibleSafeNoise([safe], dc).map((e) => e.m.id), ["safe"]);
  });

  for (const { name, m } of adversarial) {
    it(`${name}: not eligible, and no continuous job is created for it`, async () => {
      const d = decideSafeNoise(m, dc);
      assert.notEqual(d.confidence, "high", `${name} rated ${d.confidence}: ${d.summary}`);
      assert.deepEqual(eligibleSafeNoise([m], dc), []);
      const store = new NullStore();
      const env = { index: { getIndexedMessages: () => index }, prefs: undefined, profiles: undefined } as unknown as PipelineEnv;
      const job = await startContinuousJob(store as unknown as TidyJobStore, env, "acc", [m.id]);
      assert.equal(job, null);
      assert.deepEqual(store.created, []);
    });
  }

  for (const { name, m } of eventCases) {
    it(`event/deadline veto — ${name}: never eligible, no continuous job`, async () => {
      const dc2 = buildDecisionContext([...index, m]);
      const d = decideSafeNoise(m, dc2);
      assert.equal(d.confidence, "protected", `${name}: ${d.summary}`);
      assert.equal(d.protectedFamily, "upcoming_event");
      assert.deepEqual(eligibleSafeNoise([m], dc2), []);
      const store = new NullStore();
      const env = { index: { getIndexedMessages: () => [...index, m] }, prefs: undefined, profiles: undefined } as unknown as PipelineEnv;
      assert.equal(await startContinuousJob(store as unknown as TidyJobStore, env, "acc", [m.id]), null);
    });
  }

  for (const { name, m } of stillRoutine) {
    it(`not over-protected — ${name}: still eligible routine mail`, () => {
      const dc2 = buildDecisionContext([...index, m]);
      assert.deepEqual(eligibleSafeNoise([m], dc2).map((e) => e.m.id), [m.id], decideSafeNoise(m, dc2).summary);
    });
  }

  it("the veto is deterministic on wording and age: relative timing on old mail is a past occurrence", () => {
    assert.equal(eventVetoReason("Webinar tomorrow at 10:00", 1), "upcoming event timing");
    assert.equal(eventVetoReason("Webinar tomorrow at 10:00", 20), null);
    assert.equal(eventVetoReason("Your course begins on 14 October", 40), "upcoming event timing", "absolute dates are not parsed → fail closed");
    assert.equal(eventVetoReason("RSVP by Friday", 40), "RSVP or deadline");
    assert.equal(eventVetoReason("Weekend sale — 20% off everything", 1), null);
    assert.equal(eventVetoReason("Your registration is confirmed: Summit", 95), null, "season-old commitments are history");
    assert.equal(eventVetoReason("Book by Sunday for 10% off", 1), null, "commerce verbs are not participation deadlines");
    assert.equal(eventVetoReason("Return by 31 Oct for a full refund", 1), null);
    assert.equal(eventVetoReason("You're in! Welcome to the beta", 1), null, "generic acceptance is not a confirmed event");
    assert.equal(eventVetoReason("Your request has been accepted", 1), null);
    assert.equal(eventVetoReason("Save the date", 1), null);
  });

  it("a learned 'safe noise' rule for a sender still cannot auto-file that sender's event or deadline mail", () => {
    const m = { id: "r", threadId: "t", fromName: "Meetup", fromEmail: "events@meetup.example", subject: "Your registration is confirmed: Product Summit", receivedAt: daysAgo(2), inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] } as MessageMetadata;
    const v: SemanticView = { senderType: "bulk", sector: "general", intent: "marketing", relationship: "none", lifecycle: "stale", risk: "normal", ageDays: 2, evidence: [] };
    const rule = { ruleId: "r1", verdict: "safe_noise", reason: "always noise", target: { email: "events@meetup.example" }, origin: "", source: "" } as never;
    const d = mapPolicy(m, v, "safe_noise", { senderCount: 50 }, rule);
    assert.notEqual(d.confidence, "high", d.summary);
  });

  it("a continuous job over a mixed arrival snapshots ONLY the safe id, with durable origin 'continuous'", async () => {
    const store = new NullStore();
    const env = { index: { getIndexedMessages: () => index }, prefs: undefined, profiles: undefined } as unknown as PipelineEnv;
    await startContinuousJob(store as unknown as TidyJobStore, env, "acc", index.map((m) => m.id));
    assert.deepEqual(store.created, [{ ids: ["safe"], origin: "continuous" }]);
  });

  it("model confidence alone can never authorise the write: protected risk vetoes any number of supporting signals", () => {
    const m = { id: "x", threadId: "t", fromName: "Bank", fromEmail: "news@bank.example", subject: "Offers", receivedAt: daysAgo(20), inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] } as MessageMetadata;
    const strong: SemanticView = { senderType: "bulk", sector: "finance", intent: "marketing", relationship: "none", lifecycle: "stale", risk: "protected", protectedBy: "sector:finance", ageDays: 20, evidence: [] };
    const d = mapPolicy(m, strong, "safe_noise", { senderCount: 50 });
    assert.equal(d.confidence, "protected");
    assert.equal(d.destination, "keep_protected");
  });

  it("uncertain risk is never HIGH, however strong the lane evidence", () => {
    const m = { id: "y", threadId: "t", fromName: "Shop", fromEmail: "news@shop.example", subject: "Sale", receivedAt: daysAgo(20), inInbox: true, unread: true, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] } as MessageMetadata;
    const v: SemanticView = { senderType: "bulk", sector: "commerce", intent: "marketing", relationship: "none", lifecycle: "stale", risk: "uncertain", ageDays: 20, evidence: [] };
    const d = mapPolicy(m, v, "safe_noise", { senderCount: 50 });
    assert.equal(d.confidence, "uncertain");
    assert.equal(d.destination, "review_uncertain");
  });

  it("unknown intent and action-required intent never file, even with bulk/promotions signals", () => {
    const m = { id: "z", threadId: "t", fromName: "", fromEmail: "x@bulk.example", subject: "?", receivedAt: daysAgo(20), inInbox: true, unread: false, sentByMe: false, hasListUnsubscribe: true, isFromNoReply: true, labelIds: ["CATEGORY_PROMOTIONS"] } as MessageMetadata;
    const unknown: SemanticView = { senderType: "bulk", sector: "general", intent: "unknown", relationship: "none", lifecycle: "stale", risk: "normal", ageDays: 20, evidence: [] };
    assert.notEqual(mapPolicy(m, unknown, "safe_noise", { senderCount: 50 }).confidence, "high");
    const action: SemanticView = { ...unknown, intent: "action_required", actionableReason: "action required" };
    assert.equal(mapPolicy(m, action, "safe_noise", { senderCount: 50 }).confidence, "actionable");
  });
});
