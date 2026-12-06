/**
 * The reveal gate (2026-09-07 hardening). revealSignalValue is the ONLY way a protected code leaves
 * the server, so these tests drive the real function against real emitted signals and the real
 * in-memory vault — seeded through the store's test seams rather than through a Gmail sync.
 *
 * What is proved: a code-bearing signal hands its value out while the policy expiry is in the
 * future, stops the moment that expiry passes, and hands out nothing at all when the signal
 * advertises a protected value without an authoritative expiry to fail closed against.
 */
import { verifySignals, invalidateSignals, type SignalLifeStore, type SignalLives } from "./signalLifecycle";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Signal } from "@xaviour/core/schemas";
import { RuleBasedAIProvider } from "../ai/RuleBasedAIProvider";
import { buildSignals, type Classified } from "./buildSnapshot";
import { resolveSignal, _setSignalLifeForTests, _setCodeVaultForTests, _setSnapshotForTests, revealOtpCode, revealSignalValue, type Snapshot } from "./store";
import type { NormalizedMessage } from "../types";
import type { AuthenticatedUser } from "../identity";

const CODE = "447201";
const OTP_TTL_MS = 15 * 60e3;

function msg(p: Partial<NormalizedMessage> & { id: string; subject: string }): NormalizedMessage {
  return {
    threadId: `t-${p.id}`, from: { name: p.from?.name ?? "Google", email: p.from?.email ?? "no-reply@accounts.google.com" },
    to: [], snippet: "", bodyText: p.bodyText ?? "", receivedAt: p.receivedAt ?? new Date().toISOString(),
    hasListUnsubscribe: false, isFromNoReply: true, isSentByMe: false, labelIds: [], ...p,
  } as NormalizedMessage;
}

/** Real classifier + real emitter, with runSync's codeLabel step stated explicitly (see proactiveSignals.test.ts). */
async function emit(m: NormalizedMessage, codeLabel?: string): Promise<Signal> {
  const cls = await new RuleBasedAIProvider().classify([m] as never);
  const c = cls[0]!;
  if (codeLabel) c.extracted.codeLabel = codeLabel;
  const classified: Classified[] = [{ msg: m, cls: c }];
  const out = buildSignals(classified);
  assert.equal(out.length, 1, `expected exactly one signal for ${m.id}`);
  return out[0]!;
}

/** A snapshot carrying just the signals under test — every other lane is irrelevant to the gate. */
function snapshotWith(signals: Signal[]): Snapshot {
  return {
    connected: true,
    user: { firstName: "there", fullName: "Xaviour user", initials: "X" },
    summary: { dayLabel: "", messagesUnderstood: 0, handledQuietly: 0, agentStatus: "", health: "up_to_date", healthLabel: "", statusDetail: [] },
    decisions: [], waiting: [], review: [], corrections: [], people: [], activity: [],
    tidy: { itemsUnderstood: 0, safeToTidy: 0, items: [], categories: [], examples: [], recurring: [], protectedGroups: [], continuousTidy: false },
    signals,
    calendar: { dayLabel: "", headline: "", summary: "", items: [], whyNote: "" },
  };
}

/** One tenant per test, so a seeded vault can never leak into another case. */
let n = 0;
function freshUser(): AuthenticatedUser {
  n += 1;
  return { userId: `reveal-user-${n}`, tenantId: `reveal-tenant-${n}`, sessionId: `s${n}` };
}

/** Seed the store exactly as a successful sync would: the snapshot, plus the vault for live codes. */
const stores = new Map<string, SignalLifeStore>();
async function seed(signals: Signal[]): Promise<AuthenticatedUser> {
  const user = freshUser();
  const records: SignalLives = {};
  const life = { read: async () => records, update: async (fn: (r: SignalLives) => void) => { fn(records); } };
  await verifySignals(life, signals, Date.now());
  _setSignalLifeForTests(user, life);
  stores.set(user.userId, life);
  _setSnapshotForTests(user, snapshotWith(signals));
  _setCodeVaultForTests(user, Object.fromEntries(signals.filter((s) => s.sensitive).map((s) => [s.signalId, CODE])));
  return user;
}

/** A security alert whose BODY carries the code — the only route to a code-bearing security signal,
 *  since any OTP wording in the subject would classify it as an OTP instead. */
const securityWithCode = (ageMs: number) =>
  msg({ id: "sec-code", subject: "Security alert: new sign-in from Chrome on Mac", bodyText: `Confirm it was you by entering ${CODE}.`, receivedAt: new Date(Date.now() - ageMs).toISOString() });

test("reveal works before expiry: a fresh code-bearing security signal hands its value out", async () => {
  const sig = await emit(securityWithCode(60e3), "Sign-in code"); // one minute old
  assert.equal(sig.kind, "security");
  assert.equal(sig.expiry.basis, "policy", "precondition: the hardening gave it a clock");
  const user = await seed([sig]);
  assert.equal(await revealSignalValue(user, sig.signalId), CODE);
});

test("reveal fails closed after expiry: the same signal, past its policy TTL, hands out nothing", async () => {
  // Emitted at 14 minutes old so it is still inside the 2-day emission window, then aged past the
  // 15-minute code TTL. The signal is STILL in the snapshot — the expiry alone must close the gate.
  const sig = await emit(securityWithCode(14 * 60e3), "Sign-in code");
  const expired: Signal = { ...sig, expiry: { at: new Date(Date.now() - 1000).toISOString(), basis: "policy" } };
  const user = await seed([expired]);
  assert.equal(await revealSignalValue(user, expired.signalId), null, "an expired code is never handed out");
  // And the value is genuinely still sitting in the vault — it is the gate that refused, not an empty map.
  const live: Signal = { ...sig, expiry: { at: new Date(Date.now() + 60e3).toISOString(), basis: "policy" } };
  _setSnapshotForTests(user, snapshotWith([live]));
  assert.equal(await revealSignalValue(user, live.signalId), null, "snapshot cannot override durable expiry");
});

test("reveal fails closed when a protected value declares no expiry at all", async () => {
  // The invariant buildSignals now enforces, checked at the gate itself: if some future kind ever
  // advertises `sensitive` with basis "none", the safe reading is to hand nothing out.
  const sig = await emit(securityWithCode(60e3), "Sign-in code");
  const noClock: Signal = { ...sig, expiry: { at: null, basis: "none" } };
  const user = await seed([noClock]);
  assert.equal(await revealSignalValue(user, noClock.signalId), null, "no clock to fail closed against = no reveal");
});

test("a security signal without a code reveals nothing, and still states basis none", async () => {
  const sig = await emit(msg({ id: "sec-plain", subject: "Security alert: action required", labelIds: ["INBOX", "UNREAD"], bodyText: "Review suspicious activity." }));
  assert.equal(sig.kind, "security");
  assert.equal(sig.sensitive, undefined);
  assert.equal(sig.expiry.basis, "none");
  assert.equal(sig.expiry.at, null);
  const user = await seed([sig]);
  assert.equal(await revealSignalValue(user, sig.signalId), null, "nothing is advertised, so nothing is revealed");
});

test("OTP reveal is unchanged: live before its TTL, closed after, through the legacy entry point too", async () => {
  const receivedAt = new Date(Date.now() - 60e3).toISOString();
  const sig = await emit(msg({ id: "otp-1", from: { name: "Bank", email: "no-reply@bank.example" }, subject: `Your one-time code is ${CODE}`, receivedAt }), "Security code");
  assert.equal(sig.kind, "otp");
  assert.equal(sig.expiry.at, new Date(Date.parse(receivedAt) + OTP_TTL_MS).toISOString(), "the OTP TTL is what it always was");
  const user = await seed([sig]);
  assert.equal(await revealSignalValue(user, sig.signalId), CODE);
  assert.equal(await revealOtpCode(user, sig.signalId), CODE, "the legacy name is still one case of the same gate");

  const expired: Signal = { ...sig, expiry: { at: new Date(Date.now() - 1).toISOString(), basis: "policy" } };
  _setSnapshotForTests(user, snapshotWith([expired]));
  assert.equal(await revealSignalValue(user, expired.signalId), null);
  assert.equal(await revealOtpCode(user, expired.signalId), null);
});

test("an unknown signal id reveals nothing", async () => {
  const sig = await emit(securityWithCode(60e3), "Sign-in code");
  const user = await seed([sig]);
  assert.equal(await revealSignalValue(user, "s-does-not-exist"), null);
});

test("durable resolution blocks reveal even when another worker retains its old snapshot and vault", async () => {
  const sig = await emit(securityWithCode(60e3), "Sign-in code");
  const user = await seed([sig]);
  assert.equal(await resolveSignal(user, sig.signalId), true);
  assert.equal(await resolveSignal(user, sig.signalId), true);
  _setSnapshotForTests(user, snapshotWith([sig]));
  _setCodeVaultForTests(user, { [sig.signalId]: CODE });
  assert.equal(await revealSignalValue(user, sig.signalId), null);
});

test("failed refresh and storage unavailability fail closed before reveal", async () => {
  const sig = await emit(securityWithCode(60e3), "Sign-in code");
  const user = await seed([sig]);
  await invalidateSignals(stores.get(user.userId)!);
  assert.equal(await revealSignalValue(user, sig.signalId), null);
  _setSignalLifeForTests(user, { read: async () => { throw new Error("unavailable"); }, update: async () => {} });
  assert.equal(await revealSignalValue(user, sig.signalId), null);
});
