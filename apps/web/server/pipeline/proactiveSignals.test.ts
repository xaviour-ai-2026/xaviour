/**
 * Proactive signal contract for iOS Live Now (2026-09-07). Proves the four audit blockers are closed:
 *   1. delivery signals are really emitted from mail (the kind was model-only before);
 *   2. account-security events have their own kind, distinct from a code to type in;
 *   3. every signal carries an authoritative expiry whose basis is stated/policy/none — never invented;
 *   4. a protected value is advertised, never carried, and only when one genuinely exists.
 * Pure: the deterministic classifier plus the emitters. No Gmail, no Postgres, no AI.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SignalSchema } from "@xaviour/core/schemas";
import { RuleBasedAIProvider } from "../ai/RuleBasedAIProvider";
import { buildSignals, buildEventSignals, type Classified } from "./buildSnapshot";
import type { NormalizedMessage } from "../types";
import { isAutomatedSender } from "../google/automatedSender";

const now = Date.now();
const daysAgo = (d: number) => new Date(now - d * 864e5).toISOString();
/**
 * A stated renewal date that is always ahead of "today": production drops a renewal whose stated
 * date has passed (buildSnapshot.ts, `past → continue`), so a fixed calendar date in a fixture
 * silently stops matching once the real date walks past it (it did on 2026-09-13).
 */
const renewsOn = new Date(now + 20 * 864e5).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

function msg(p: Partial<NormalizedMessage> & { id: string; subject: string }): NormalizedMessage {
  return {
    threadId: `t-${p.id}`, from: { name: p.from?.name ?? "Service", email: p.from?.email ?? "no-reply@service.example" },
    to: [], snippet: "", bodyText: p.bodyText ?? "", receivedAt: p.receivedAt ?? daysAgo(0),
    hasListUnsubscribe: false, isFromNoReply: true, isSentByMe: false, labelIds: [], ...p,
  } as NormalizedMessage;
}

/**
 * Run the real classifier, then the real emitter — the same two steps the sync performs.
 * `codeLabels` mirrors the one step in between that lives in runSync: when extractOtpCode finds a
 * code in an OTP or security mail it vaults the value and stamps `extracted.codeLabel`
 * ("Security code" for an OTP, "Sign-in code" for a security alert). Stating it here keeps these
 * tests on the expiry policy rather than on the extraction regex.
 */
async function signalsFor(
  messages: NormalizedMessage[],
  codeLabels: Record<string, string> = {},
): Promise<ReturnType<typeof buildSignals>> {
  const ai = new RuleBasedAIProvider();
  // The classifier only ever sees pseudonymized text; ids and structure carry through unchanged.
  const cls = await ai.classify(messages.map((m) => ({ ...m, bodyText: m.bodyText, subject: m.subject })) as never);
  const byId = new Map(cls.map((c) => [c.messageId, c]));
  const classified: Classified[] = messages.map((m) => {
    const c = byId.get(m.id)!;
    const label = codeLabels[m.id];
    if (label) c.extracted.codeLabel = label;
    return { msg: m, cls: c };
  });
  return buildSignals(classified);
}

/** The one documented TTL for a protected code. Duplicated deliberately: a test that reads the
 *  constant it is checking proves nothing about the constant changing. */
const OTP_TTL_MS = 15 * 60e3;

test("a delivery mail becomes a real delivery signal — the kind is emitted, not just modelled", async () => {
  const out = await signalsFor([msg({ id: "d1", from: { name: "Parcel Post", email: "noreply@parcelpost.example" }, subject: "Your parcel is out for delivery" })]);
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.kind, "delivery");
  if (s.kind !== "delivery") return;
  assert.equal(s.carrier, "Parcel Post");
  assert.equal(s.signalId, "s-d1");
  assert.equal(s.createdAt, s.sourceRef.receivedAt, "created time is the source's own, never derived");
});

test("informational security notices are not live just because they are recent", async () => {
  assert.deepEqual(await signalsFor([
    msg({ id: "s1", subject: "Security alert: new sign-in from Chrome on Mac", labelIds: ["INBOX", "UNREAD"] }),
    msg({ id: "s2", subject: "Your password was changed", labelIds: ["INBOX", "UNREAD"] }),
  ]), []);
});

test("actionable security requires fresh unread inbox state, without a 48-hour window", async () => {
  const base = { subject: "Security alert: action required", receivedAt: new Date(now - 72 * 3600e3).toISOString() };
  const out = await signalsFor([
    msg({ ...base, id: "risk", labelIds: ["INBOX", "UNREAD"] }),
    msg({ ...base, id: "read", labelIds: ["INBOX"] }),
    msg({ ...base, id: "archived", labelIds: ["UNREAD"] }),
    msg({ ...base, id: "resolved", subject: "Security alert resolved: no action required", labelIds: ["INBOX", "UNREAD"] }),
  ]);
  assert.deepEqual(out.map((s) => s.signalId), ["s-risk"]);
});

test("every emitted signal states an authoritative expiry, and an undated one says none rather than inventing a time", async () => {
  const out = await signalsFor([
    msg({ id: "o1", subject: "Your verification code is 123456" }),
    msg({ id: "r1", from: { name: "Lingotrail", email: "billing@lingotrail.example" }, subject: `Your subscription renews on ${renewsOn}` }),
    msg({ id: "r2", from: { name: "Vendor", email: "billing@vendor.example" }, subject: "Your plan renews soon" }),
    msg({ id: "sec1", subject: "Security alert: action required", labelIds: ["INBOX", "UNREAD"] }),
  ]);
  for (const s of out) {
    assert.ok(["stated", "policy", "none"].includes(s.expiry.basis), `${s.kind} declares a basis`);
    if (s.expiry.basis === "none") assert.equal(s.expiry.at, null, `${s.kind}: basis none carries no time`);
    else assert.ok(s.expiry.at && !Number.isNaN(Date.parse(s.expiry.at)), `${s.kind}: a stated/policy basis carries a real time`);
  }
  const byKind = (k: string) => out.find((s) => s.kind === k)!;
  assert.equal(byKind("otp").expiry.basis, "policy", "a code expires by documented product rule, not by a stated time");
  assert.equal(byKind("security").expiry.basis, "none", "a security event states no end — none is claimed");
  const dated = out.filter((s) => s.kind === "renewal" && s.expiry.basis === "stated");
  const undated = out.filter((s) => s.kind === "renewal" && s.expiry.basis === "none");
  assert.equal(dated.length, 1, "a stated due date becomes a stated expiry");
  assert.equal(undated.length, 1, "an undated renewal never gets a fabricated one");
});

test("a protected value is advertised but never carried; a signal without one says nothing", async () => {
  const out = await signalsFor([
    msg({ id: "o2", from: { name: "Bank", email: "no-reply@bank.example" }, subject: "Your one-time code is 447201" }),
    msg({ id: "d2", from: { name: "DHL", email: "noreply@dhl.com" }, subject: "Your parcel 1Z99X999999 is out for delivery" }),
  ]);
  const otp = out.find((s) => s.kind === "otp")!;
  const delivery = out.find((s) => s.kind === "delivery")!;
  // The emitter never sees the code (it is vaulted upstream), so nothing here can carry it.
  assert.equal(JSON.stringify(otp).includes("447201"), false, "the code never appears anywhere in the signal");
  assert.equal(otp.summary.includes("447201"), false, "the display-safe summary masks the digits");
  assert.match(otp.summary, /•••/);
  assert.equal(delivery.sensitive, undefined, "a tracking number is context, not a protected value");
  assert.equal(delivery.summary.includes("1Z99X999999"), true, "non-sensitive context stays readable");
});

test("the union still validates: every emitted signal parses against the shared schema", async () => {
  const out = await signalsFor([
    msg({ id: "p1", subject: "Your verification code is 998877" }),
    msg({ id: "p2", from: { name: "Google", email: "no-reply@accounts.google.com" }, subject: "Security alert: action required", labelIds: ["INBOX", "UNREAD"] }),
    msg({ id: "p3", from: { name: "Parcel Post", email: "noreply@parcelpost.example" }, subject: "We will deliver your item today" }),
    msg({ id: "p4", from: { name: "Lingotrail", email: "billing@lingotrail.example" }, subject: `Your subscription renews on ${renewsOn}` }),
  ]);
  assert.equal(out.length, 4);
  for (const s of out) SignalSchema.parse(s);
  const cal = buildEventSignals([{ id: "e1", title: "Standup", start: new Date(now + 30 * 60e3).toISOString(), end: new Date(now + 60 * 60e3).toISOString(), location: "", attendeeCount: 2, description: "", allDay: false }], now);
  assert.equal(cal.length, 1);
  SignalSchema.parse(cal[0]);
  assert.equal(cal[0]!.expiry.basis, "stated", "the calendar states both ends — the most authoritative expiry we have");
});

// ─────────────────────────────────────────────────────────────────────────────
// Code expiry hardening (2026-09-07). Before this, a code carried by a security alert inherited
// expiry basis "none", so revealSignalValue had no clock to fail closed against and the value
// stayed available for the alert's whole two-day emission window.

test("a security alert that carries a code expires on the OTP policy TTL, not the emission window", async () => {
  const receivedAt = new Date(now - 60e3).toISOString(); // a minute ago: comfortably live
  // Subject must NOT read as OTP language, or the classifier files it as an OTP (that branch is
  // tested first, by design). The code reaches the vault from the BODY, via extractOtpCode.
  const out = await signalsFor(
    [msg({ id: "sc1", from: { name: "Google", email: "no-reply@accounts.google.com" }, subject: "Security alert: new sign-in from Chrome on Mac", bodyText: "Confirm it was you by entering 447201.", receivedAt })],
    { sc1: "Sign-in code" },
  );
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.kind, "security");
  assert.deepEqual(s.sensitive, { kind: "code", label: "Sign-in code" }, "it advertises the protected value");
  assert.equal(s.expiry.basis, "policy", "a carried code expires by documented product rule");
  assert.equal(s.expiry.at, new Date(Date.parse(receivedAt) + OTP_TTL_MS).toISOString(), "exactly the OTP TTL from receipt");
  assert.equal(JSON.stringify(s).includes("447201"), false, "and the value itself still never travels");
});

test("actionable security has no invented source expiry", async () => {
  const out = await signalsFor([msg({ id: "risk-no-code", subject: "Security alert: action required", labelIds: ["INBOX", "UNREAD"] })]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0]!.expiry, { at: null, basis: "none" });
});

test("OTP behaviour is unchanged by the hardening: same policy basis, same time, legacy expiresAt intact", async () => {
  const receivedAt = new Date(now - 60e3).toISOString();
  const out = await signalsFor(
    [msg({ id: "oc1", from: { name: "Bank", email: "no-reply@bank.example" }, subject: "Your one-time code is 447201", receivedAt })],
    { oc1: "Security code" },
  );
  const s = out[0]!;
  assert.equal(s.kind, "otp");
  if (s.kind !== "otp") return;
  const expected = new Date(Date.parse(receivedAt) + OTP_TTL_MS).toISOString();
  assert.equal(s.expiry.basis, "policy");
  assert.equal(s.expiry.at, expected, "the OTP expiry is the value it always was");
  assert.equal(s.expiresAt, expected, "the legacy field the web rail reads is untouched");
  assert.deepEqual(s.sensitive, { kind: "code", label: "Security code" });
});

test("the invariant holds across kinds: anything advertising a code states a policy expiry", async () => {
  const out = await signalsFor(
    [
      msg({ id: "iv1", from: { name: "Bank", email: "no-reply@bank.example" }, subject: "Your one-time code is 447201" }),
      msg({ id: "iv2", from: { name: "Google", email: "no-reply@accounts.google.com" }, subject: "Security alert: new device added", bodyText: "Confirm with 998877." }),
      msg({ id: "iv3", from: { name: "Parcel Post", email: "noreply@parcelpost.example" }, subject: "Your parcel 1Z99X999999 is out for delivery" }),
    ],
    { iv1: "Security code", iv2: "Sign-in code" },
  );
  assert.equal(out.length, 3);
  for (const s of out) {
    if (!s.sensitive) continue;
    assert.equal(s.expiry.basis, "policy", `${s.kind}: a protected value must carry a clock to fail closed against`);
    assert.ok(s.expiry.at !== null, `${s.kind}: basis policy always carries a real time`);
  }
  assert.equal(out.filter((s) => s.sensitive).length, 2, "the two code-bearing kinds, and only those");
});

test("a newer resolved message suppresses an older actionable alert in the same thread", async () => {
  const out = await signalsFor([
    msg({ id: "new-resolved", threadId: "risk-thread", subject: "Security alert resolved: no action required", labelIds: ["INBOX", "UNREAD"] }),
    msg({ id: "old-risk", threadId: "risk-thread", subject: "Security alert: action required", labelIds: ["INBOX", "UNREAD"] }),
  ]);
  assert.deepEqual(out, []);
});

// ---------------------------------------------------------------------------------------------------
// Real upcoming-travel shapes from the 2026-09-11 mailbox audit. `isFromNoReply` is computed by the
// SAME rule the Gmail adapter uses, so these prove the pipeline end to end rather than a hand-set flag.
// ---------------------------------------------------------------------------------------------------

function real(p: Partial<NormalizedMessage> & { id: string; subject: string; from: { name: string; email: string } }): NormalizedMessage {
  return msg({ ...p, isFromNoReply: isAutomatedSender(p.from.email) });
}
const nextWeek = new Date(now + 5 * 864e5);
const nextWeekLabel = `${nextWeek.getDate()} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][nextWeek.getMonth()]}`;
const nextWeekLong = `${nextWeek.getDate()} ${["January","February","March","April","May","June","July","August","September","October","November","December"][nextWeek.getMonth()]} ${nextWeek.getFullYear()}`;

test("automated-sender rule: airline/booking mailboxes count, people do not", () => {
  for (const e of ["service@service.ryanairemail.com", "bookings@aircoach.ie", "automated@airbnb.com", "no-reply@example.com", "noreply@parcelpost.example", "notifications@github.com"]) {
    assert.ok(isAutomatedSender(e), `${e} is automated`);
  }
  for (const e of ["olivia.ogorman@example.com", "laura@kestrel.example", "alex@outlook.com"]) {
    assert.ok(!isAutomatedSender(e), `${e} is a person`);
  }
});

test("Ryanair service@ sender with a future travel date becomes a flight signal that lives until that date", async () => {
  const out = await signalsFor([real({
    id: "ry", from: { name: "Ryanair", email: "service@service.ryanairemail.com" }, hasListUnsubscribe: true,
    subject: "W5KHSG | Manage your booking in seconds", receivedAt: daysAgo(9),
    bodyText: `Everything you need is in the Ryanair app. Madrid (MAD) Reservation: W5KHSG. Date: ${nextWeekLabel}, 07:00. Gate closes: 06:30. Your flight departure and check-in details.`,
  })]);
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.kind, "flight");
  assert.equal(s.signalId, "s-ry");
  assert.equal(s.expiry.basis, "stated");
  assert.ok(Date.parse(s.expiry.at!) > now, "a 9-day-old confirmation for future travel is still live");
});

test("Airbnb automated@ reservation reminder becomes a reservation signal", async () => {
  const out = await signalsFor([real({
    id: "ab", from: { name: "Airbnb", email: "automated@airbnb.com" }, hasListUnsubscribe: true,
    subject: `Reservation reminder - ${nextWeekLong}`, receivedAt: daysAgo(1),
    bodyText: "Pack your bags! It's almost time for your trip to Madrid, Spain. Room hosted by Josu.",
  })]);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.kind, "reservation");
  assert.equal(out[0]!.expiry.basis, "stated");
});

test("Aircoach bookings@ attachment-only ticket becomes a transport reservation whose note names the attachment", async () => {
  const out = await signalsFor([real({
    id: "ac", from: { name: "Aircoach", email: "bookings@aircoach.ie" },
    subject: `Aircoach ticket for Sat ${nextWeek.getDate()}th ${nextWeekLabel.split(" ")[1]} ${nextWeek.getFullYear()} (Out)`, receivedAt: daysAgo(0),
    bodyText: "Your ticket cannot be rendered in a text viewer.", attachmentNames: ["ticket.pdf"],
  })]);
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.kind, "reservation");
  if (s.kind !== "reservation") return;
  assert.equal(s.typeLabel.startsWith("Ticket"), true);
  assert.equal(s.expiry.basis, "stated", "the date comes from the subject, not invented");
  assert.match(s.note ?? "", /attached file \(ticket\.pdf\)/);
  assert.equal(s.summary, "Aircoach ticket for Sat " + nextWeek.getDate() + "th " + nextWeekLabel.split(" ")[1] + " " + nextWeek.getFullYear() + " (Out)", "summary is the subject only — nothing derived from an unreadable body");
});

test("a support ticket is not travel, and a receipt for a booking stays a receipt", async () => {
  const out = await signalsFor([
    real({ id: "sup", from: { name: "Helpdesk", email: "support@vendor.example" }, subject: "Your support ticket #48213 has been updated", bodyText: "We are looking into your issue." }),
    real({ id: "rec", from: { name: "Aircoach", email: "bookings@aircoach.ie" }, subject: "Your payment receipt for Aircoach booking NEOE-SMAI-MCKQ", bodyText: "Your receipt cannot be rendered in a text viewer." }),
  ]);
  assert.deepEqual(out.map((s) => s.signalId), []);
});

const pastDay = new Date(now - 4 * 864e5);
const pastLabel = `${pastDay.getDate()} ${["January","February","March","April","May","June","July","August","September","October","November","December"][pastDay.getMonth()]} ${pastDay.getFullYear()}`;
test("an undated booking still ages out; a past-dated one is dropped", async () => {
  const out = await signalsFor([
    real({ id: "old", from: { name: "Hotel", email: "reservations@hotel.example" }, subject: "Your booking confirmation", receivedAt: daysAgo(5) }),
    real({ id: "past", from: { name: "Hotel", email: "reservations@hotel.example" }, subject: `Your booking confirmation for ${pastLabel}`, receivedAt: daysAgo(10) }),
    real({ id: "fresh", from: { name: "Hotel", email: "reservations@hotel.example" }, subject: "Your booking confirmation", receivedAt: daysAgo(1) }),
  ]);
  assert.deepEqual(out.map((s) => s.signalId), ["s-fresh"]);
});
