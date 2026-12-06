/**
 * Phase 3A-C evidence pass, end to end on recorded synthetic Gmail responses (no network, no model, no credentials).
 * What is pinned: which bodies are read (shown Situations' machine notices only, never quiet mail); the model gets
 * pseudonymized text only; nothing readable from a body is persisted; claims survive a restart and are not re-read;
 * and the two verified lowerings happen only on the evidence the rules require.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GmailAdapter, type MessageMetadata } from "../../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../src/connectors/gmailTransport.ts";
import type { ModelEvidence } from "../../src/evidence.ts";
import { validEvidence } from "../../src/evidence.ts";
import { parseModelEvidence } from "../../src/shadow/evidenceModel.ts";
import { MemoryShadowStore } from "../../src/shadow/memoryStore.ts";
import { classifyMetadata } from "../../src/shadow/prefilter.ts";
import { runOnce } from "../../src/shadow/runner.ts";
import { StubModel } from "../../src/stubModel.ts";
import { fullPath, gmailMessage, listPath, MARTA, metadataScript, ScriptedFetch, SELF, type SynthMessage, type Script } from "../gmailFixtures.ts";

const SESSION = { tenantId: "t-syn", userId: "u-sam" };
const SUPPORT = "Cloud Support <no-reply-support@cloud.example>";
const BILL = "Acme Billing <payments-noreply@acme.example>";
const NONE: ModelEvidence = { next_move: null, payment_status: null, action_required: null, initiated_by_user: null, deadline: null, authored_by_reader: null };

const MAIL: SynthMessage[] = [
  { id: "c1", threadId: "tc1", from: SUPPORT, to: [SELF], subject: "Cloud Support: You have opened a new Support case: 100000000000001", at: "2026-10-01T06:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "You have opened a new case. Our service team is currently reviewing your request. ZXCANARY401." },
  { id: "c2", threadId: "tc2", from: SUPPORT, to: [SELF], subject: "[Case 100000000000001] New correspondence added", at: "2026-10-01T08:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "Hello Sam, thank you. Our service team is currently reviewing your request and we will get back to you within 24 hours. ZXCANARY402." },
  { id: "p1", threadId: "tp1", from: BILL, to: [SELF], subject: "Acme Workspace: Payment was declined for example.org", at: "2026-10-01T07:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "Your payment of EUR 49.00 for invoice INV-2026-0042 was declined. ZXCANARY403 4111111111111111." },
  { id: "p2", threadId: "tp2", from: BILL, to: [SELF], subject: "Acme Workspace: We've received your payment for example.org", at: "2026-10-01T09:00:00.000Z", labels: ["INBOX", "CATEGORY_UPDATES"], body: "We've received your payment of EUR 49.00 for invoice INV-2026-0042. Thank you for your payment. ZXCANARY404." },
  { id: "n1", threadId: "tn1", from: "Shop <noreply@shop.example>", to: [SELF], subject: "Your weekly deals", at: "2026-10-01T05:00:00.000Z", listUnsubscribe: true, labels: ["INBOX", "CATEGORY_PROMOTIONS"], body: "20% off everything. ZXCANARY405." },
  { id: "h1", threadId: "th1", from: `Marta Vidal <${MARTA}>`, to: [SELF], subject: "Contract question", at: "2026-10-01T08:30:00.000Z", body: "Hi Sam, could you confirm the contract terms before Friday? ZXCANARY406." },
];

function setup(store: MemoryShadowStore, model: (subject: string) => Partial<ModelEvidence> | null, unreadable: string[] = []) {
  const script: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "7000" } }], [listPath()]: [{ status: 200, body: { messages: MAIL.map((m) => ({ id: m.id })) } }], ...metadataScript(MAIL) };
  for (const m of MAIL) script[fullPath(m.id)] = unreadable.includes(m.id) ? [{ status: 500 }] : [{ status: 200, body: gmailMessage(m, "full") }];
  const fetch = new ScriptedFetch(script);
  const requestLog: RequestLogEntry[] = [];
  const now = () => "2026-10-01T10:00:00.000Z";
  const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: fetch.fetch, log: requestLog, sleep: async () => {}, now });
  const adapter = new GmailAdapter(transport, { tenantId: SESSION.tenantId, userId: SESSION.userId, accountId: "acc-syn", selfEmail: SELF, classify: classifyMetadata as (m: MessageMetadata) => string, now });
  const stub = new StubModel();
  const seen: { subject: string; text: string; selfToken: string }[] = [];
  const readEvidence = async (subject: string, text: string, selfToken: string) => {
    seen.push({ subject, text, selfToken });
    const m = model(subject);
    return { out: m === null ? null : { ...NONE, ...m }, usage: { modelClass: "small", modelId: "stub", purpose: "comm.evidence", inputTokens: 100, outputTokens: 20, costUsd: 0.0002, latencyMs: 1, outcome: "ok" } };
  };
  const run = (extra: { listMail?: boolean; rereadEvidenceWithoutModel?: boolean; maxEvidenceBodies?: number } = {}) => runOnce({ session: SESSION, accountId: "acc-syn", selfEmail: SELF, adapter, requestLog, store, now, readEvidence,
    read: async (text, tokens) => ({ out: stub.extract(text, tokens) }), ...extra });
  return { run, fetch, seen };
}
const modelFor = (subject: string): Partial<ModelEvidence> => /case/i.test(subject) ? { next_move: "other" } : /declined/.test(subject) ? { payment_status: "failed" } : /received/.test(subject) ? { payment_status: "received" } : {};

test("3A-C evidence pass: bounded, just in time, pseudonymized, claims only; one verified lowering", async () => {
  const store = new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z");
  const { run, fetch, seen } = setup(store, modelFor);
  const r = await run();
  // Which bodies: the four notices of shown Situations. Never the promo; the person's mail is read by comm.understand.
  const evidenceReads = seen.length;
  assert.equal(evidenceReads, 4);
  assert.ok(!fetch.calls.some((c) => c.url.includes("/messages/n1?format=full")), "quiet mail is never opened");
  assert.deepEqual([r.evidence.read, r.evidence.selected, r.evidence.skippedByCap, r.evidence.fetchFailed], [4, 4, 0, 0]);
  // The model saw pseudonymized text only.
  for (const s of seen) { assert.doesNotMatch(s.text, /sam@syncorp|\d{6,}/); assert.match(s.selfToken, /^PERSON_\d+$/); }
  // What it changed, and why.
  const changed = Object.fromEntries(r.evidence.changed.map((c) => [c.reason, `${c.from}->${c.to}`]));
  // The payment (decline and receipt read in the same pass, related by the same invoice) is the only lowering. The
  // support case stays shown however sure both readers are that the vendor owns the next move (review round 1).
  // Phase 3G: the vendor's own "we're on it" moves the case to Waiting; the verified payment reads handled with or without
  // its bodies (headers settle it, the bodies confirm the same reference), so it is no longer a level change.
  assert.deepEqual(changed, { WAITING_ON_VENDOR: "must_know->watching" });
  assert.ok(r.evidence.confirmed >= 3 && r.evidence.agreed >= 3);
  // Nothing readable from a body is stored: no canary, no card number, no invoice number, no amount, no sentence.
  const dump = JSON.stringify(store.dump());
  assert.doesNotMatch(dump, /ZXCANARY|4111|INV-2026|49\.00|reviewing your request|get back to you|"refs"/);
  assert.ok([...store.evidence.values()].some((c) => (c.relations ?? []).some((r) => r.kind === "same_payment_reference")), "the decline and its receipt are related, by event id only");
  assert.ok(store.evidence.size > 0 && [...store.evidence.values()].every(validEvidence));
  assert.deepEqual([r.storedDataAudit.bodyLikeStrings, r.storedDataAudit.invalidEvidence], [0, 0]);
  // The evidence rows add no number of any kind (the case number lives only in the stored subject line, as before).
  assert.doesNotMatch(JSON.stringify([...store.evidence.values()]), /100000000000001|4111|INV|EUR|49\.00/);
  assert.ok(store.modelUsage.some((u) => u.purpose === "comm.evidence") && store.modelUsage.every((u) => !("text" in u)));
  // A restart replays the claims and reads nothing again; the levels are the same.
  const again = setup(store, () => { throw new Error("must not be asked again"); });
  const r2 = await again.run();
  assert.deepEqual([r2.evidence.selected, again.seen.length], [0, 0]);
  const levels = (x: typeof r) => Object.fromEntries(x.situations.map((s) => [s.id, s.attention]));
  assert.deepEqual(levels(r2), levels(r));
});

test("3A-C evidence pass: no model reading, or a reader that disagrees, changes nothing that would lower", async () => {
  // Phase 3G: the deterministic reader alone, on the vendor's own trusted mail, may say the vendor owns the case (the
  // model's silence is not disagreement); a model that disagrees ("unknown") keeps it shown. Nothing lowers a payment.
  const silent = setup(new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z"), () => null);
  const rs = await silent.run();
  assert.deepEqual(rs.evidence.changed.map((c) => [c.reason, c.to]), [["WAITING_ON_VENDOR", "watching"]]);
  assert.equal(rs.canvas.status, "NEEDS_YOU");
  const disagree = setup(new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z"), (s: string) => (/case/i.test(s) ? { next_move: "unknown" as const } : /received/.test(s) ? { payment_status: "pending" as const } : {}));
  const rd = await disagree.run();
  assert.deepEqual(rd.evidence.changed.filter((c) => c.to === "watching" || (c.from === "needs_you" && c.to === "must_know")), []);
  assert.equal(rd.canvas.status, "NEEDS_YOU");
});

test("3A-C re-read: bodies first read while the model failed are re-read once, with no listing, and only those", async () => {
  const store = new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z");
  const first = setup(store, () => null); // the model is down: deterministic claims only, nothing confirmed
  const r1 = await first.run();
  assert.deepEqual([r1.evidence.read, r1.evidence.confirmed, r1.evidence.modelNoReading], [4, 0, 4]);
  const second = setup(store, modelFor);
  const r2 = await second.run({ listMail: false, rereadEvidenceWithoutModel: true });
  assert.equal(r2.outcome, "not_listed");
  assert.ok(!second.fetch.calls.some((c) => c.url.includes("/messages?") || c.url.includes("/history") || c.url.includes("format=metadata")), "nothing is listed");
  assert.deepEqual([r2.evidence.read, r2.evidence.modelOk], [4, 4], "the same four bodies, once each");
  assert.ok(r2.evidence.confirmed >= 3);
  assert.deepEqual(Object.fromEntries(r2.evidence.changed.map((c) => [c.reason, c.to])), { WAITING_ON_VENDOR: "watching" }); // Phase 3G
  // A third run re-reads nothing: every body now has its model reading.
  const third = setup(store, () => { throw new Error("must not be asked again"); });
  const r3 = await third.run({ listMail: false, rereadEvidenceWithoutModel: true });
  assert.deepEqual([r3.evidence.selected, third.seen.length], [0, 0]);
  assert.doesNotMatch(JSON.stringify(store.dump()), /ZXCANARY|4111|INV-2026|49\.00/);
});

test("3A-C review round 2: a payment Situation is read whole or not at all; an unreadable body is recorded and retried at most three times", async () => {
  // M-d, starvation: with room for one body only, the payment Situation (decline + receipt) is never read in halves.
  const tight = new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z");
  for (let k = 0; k < 2; k++) {
    const t = setup(tight, modelFor);
    const r = await t.run({ maxEvidenceBodies: 1 });
    assert.ok(!t.seen.some((x) => /payment/i.test(x.subject)), "neither payment body is read alone");
    assert.ok(r.evidence.skippedByCap >= 2);
  }
  const full = setup(tight, modelFor);
  const rf = await full.run({ maxEvidenceBodies: 2 });
  assert.equal(full.seen.filter((x) => /payment/i.test(x.subject)).length, 2, "with room, both are read together");
  assert.ok(!rf.evidence.changed.some((c) => c.reason === "PAYMENT_VERIFIED_RECEIVED"), "Phase 3G: the verified payment is handled, not a lowering to must_know");
  // M-d, unreadable: recorded, not chosen again by an ordinary pull; retried on request, at most three reads in all.
  const store = new MemoryShadowStore(() => "2026-10-01T10:00:00.000Z");
  const first = setup(store, modelFor, ["c2"]);
  const a = await first.run();
  assert.equal(a.evidence.fetchFailed, 1);
  const again = setup(store, modelFor, ["c2"]);
  const b = await again.run();
  assert.equal(b.evidence.selected, 0, "an ordinary pull does not retry it");
  let retries = 0;
  for (let k = 0; k < 5; k++) { const x = setup(store, modelFor, ["c2"]); const r = await x.run({ listMail: false, rereadEvidenceWithoutModel: true }); retries += r.evidence.fetchFailed; }
  assert.equal(retries, 2, "two more tries on request, then never again");
});

test("E7 the model's evidence answer is parsed strictly or not at all", () => {
  const full = { next_move: "other", payment_status: null, action_required: "conditional", initiated_by_user: "unknown", deadline: "2026-10-31", authored_by_reader: "unknown" };
  assert.deepEqual(parseModelEvidence(JSON.stringify(full)), full);
  assert.deepEqual(parseModelEvidence(`Sure: ${JSON.stringify({ next_move: "user" })} done`), { ...NONE, next_move: "user" }, "missing keys are null");
  for (const bad of [{ ...full, next_move: "the vendor" }, { ...full, deadline: "31 October" }, { ...full, payment_status: 3 }]) assert.equal(parseModelEvidence(JSON.stringify(bad)), null, JSON.stringify(bad));
  assert.equal(parseModelEvidence("no json here"), null);
  assert.deepEqual(parseModelEvidence(JSON.stringify({ ...full, note: "ignored free text" })), full, "unknown keys never ride along");
});
