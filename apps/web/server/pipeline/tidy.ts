/**
 * Phase 2 Tidy engine — three lanes, deterministic, reversible, tiny batches.
 *  safe_noise     → label "Xaviour/Tidy-7d"   + archive (remove INBOX)
 *  reference      → label "Xaviour/Reference" + archive
 *  needs_judgment → never touched automatically
 * Signals used (NO AI): Gmail CATEGORY_* labels, IMPORTANT/STARRED, unread
 * age, List-Unsubscribe, sender frequency across the index, subject patterns.
 * Nothing is ever deleted; every executed batch is recorded locally and can
 * be undone with one call (re-add INBOX, remove the Xaviour label).
 * EXECUTION GATE: prepare → the user's explicit YES → execute. Max 20/batch.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  batchModifyLabels,
  ensureLabel,
  fetchMetadataBatch,
  listMessageIds,
  type MessageMetadata,
} from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
// Phase 2: index + decision memory come in through the per-user PipelineEnv.
import type { PipelineEnv } from "./env";
import type { PreferenceStore } from "./preferences";

/**
 * Shared user-preference gate for BOTH tidy lanes. Returns a rejection reason
 * when a learned rule forbids this lane, or null to continue with heuristics.
 * User rules override every heuristic below them.
 */
function userRuleBlocks(prefs: PreferenceStore, fromEmail: string, lane: "safe_noise" | "reference"): string | null {
  const never = prefs.neverAuto(fromEmail);
  if (never) return `Your rule: ${never.verdict.replace(/_/g, " ")} — "${never.reason}"`;
  const forced = prefs.forcedLane(fromEmail);
  if (forced && forced !== lane) return `Your rule pins this sender to ${forced.replace("_", " ")}`;
  return null;
}

export type TidyLane = "safe_noise" | "reference" | "needs_judgment";

const TIDY_LABEL = "Xaviour/Tidy-7d";
const REFERENCE_LABEL = "Xaviour/Reference";
// ephemeral dev cache, classified EPHEMERAL SERVER Phase 2 — stays on a local JSON file.
const BATCH_FILE = path.join(process.cwd(), ".xaviour-cache", "tidy-batches.json");
const MAX_BATCH = 100; // raised from 20 after the canary + first batch proved the round-trip (2026-08-15)

// Records that must be RETAINED (reference lane), per the user's list.
const REFERENCE_RE = /\b(receipt|invoice|order|payment|statement|bank(ing)?|iban|transfer|travel|flight|itinerary|booking|reservation|security|sign[- ]?in|verification|password|lease|rent|tenanc|maintenance|property|apartment|housing|immigration|visa|residence|permit|legal|solicitor|contract|insurance|tax|revenue|payslip|salary)\b/i;

export interface TidyCandidate {
  id: string;
  threadId: string;
  sender: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  lane: TidyLane;
  /** Human-readable, per-message qualification — shown before any execution. */
  why: string;
  proposedAction: string;
}

interface TidyBatchRecord {
  batchId: string;
  preparedAt: string;
  executedAt?: string;
  undoneAt?: string;
  labelName: string;
  labelId?: string;
  messages: TidyCandidate[];
}

function loadBatches(): TidyBatchRecord[] {
  try {
    return JSON.parse(readFileSync(BATCH_FILE, "utf8")) as TidyBatchRecord[];
  } catch {
    return [];
  }
}
function saveBatches(batches: TidyBatchRecord[]): void {
  mkdirSync(path.dirname(BATCH_FILE), { recursive: true });
  writeFileSync(BATCH_FILE, JSON.stringify(batches, null, 2));
}

/** Deterministic lane assignment from metadata + index-wide sender frequency. */
export function laneFor(m: MessageMetadata, senderCount: number): { lane: TidyLane; why: string } {
  const labels = m.labelIds ?? [];
  if (labels.includes("IMPORTANT") || labels.includes("STARRED")) {
    return { lane: "needs_judgment", why: "Marked important/starred by Gmail — not touched" };
  }
  if (REFERENCE_RE.test(m.subject)) {
    return { lane: "reference", why: "Subject matches a retained-records pattern (receipts/banking/travel/security/housing/legal)" };
  }
  const bulk = m.hasListUnsubscribe || labels.includes("CATEGORY_PROMOTIONS") || labels.includes("CATEGORY_SOCIAL");
  const ageDays = Math.floor((Date.now() - Date.parse(m.receivedAt)) / 864e5);
  if (bulk && ageDays >= 7) {
    const freq = senderCount >= 3 ? `; sender has ${senderCount} mails in the archive (recurring bulk)` : "";
    return {
      lane: "safe_noise",
      why: `${labels.includes("CATEGORY_PROMOTIONS") ? "Gmail-categorized promotion" : "Bulk sender (List-Unsubscribe)"}, ${ageDays}d old, never marked important${freq}`,
    };
  }
  return { lane: "needs_judgment", why: "No safe deterministic signal" };
}

/**
 * Prepare the first real batch: up to 20 CLEARLY safe messages — Gmail-
 * categorized promotions in the inbox, ≥7d old, not important/starred, from
 * recurring bulk senders. Stored locally as pending; nothing touches Gmail.
 */
export async function prepareBatch(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string): Promise<TidyBatchRecord> {
  const { ids } = await listMessageIds(ctx, "in:inbox category:promotions older_than:7d -is:starred -is:important", 40);
  const metas = await fetchMetadataBatch(ctx, ids, myEmail);

  const senderCounts = new Map<string, number>();
  for (const m of env.index.getIndexedMessages()) {
    senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1);
  }

  const candidates: TidyCandidate[] = [];
  for (const m of metas) {
    const { lane, why } = laneFor(m, senderCounts.get(m.fromEmail) ?? 0);
    if (lane !== "safe_noise") continue; // first batch: strictly the safest lane
    candidates.push({
      id: m.id,
      threadId: m.threadId,
      sender: m.fromName,
      fromEmail: m.fromEmail,
      subject: m.subject,
      receivedAt: m.receivedAt,
      lane,
      why,
      proposedAction: `Add label "${TIDY_LABEL}" + archive (remove from inbox). Reversible.`,
    });
    if (candidates.length >= MAX_BATCH) break;
  }

  const batch: TidyBatchRecord = {
    batchId: `tidy-${Date.now().toString(36)}`,
    preparedAt: new Date().toISOString(),
    labelName: TIDY_LABEL,
    messages: candidates,
  };
  const batches = loadBatches().filter((b) => b.executedAt); // drop stale pending
  batches.push(batch);
  saveBatches(batches);
  return batch;
}

/**
 * Canary batch (the user's safety change): N messages from an existing
 * prepared batch — distinct senders, ranked by archive-wide sender frequency
 * (the most obviously-bulk senders first). No Gmail access needed.
 */
export function prepareCanary(env: PipelineEnv, fromBatchId: string, size = 5): TidyBatchRecord {
  const batches = loadBatches();
  const source = batches.find((b) => b.batchId === fromBatchId);
  if (!source) throw new Error(`Source batch ${fromBatchId} not found`);

  const senderCounts = new Map<string, number>();
  for (const m of env.index.getIndexedMessages()) {
    senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1);
  }
  const seenSenders = new Set<string>();
  const picked = [...source.messages]
    .sort((a, b) => (senderCounts.get(b.fromEmail) ?? 0) - (senderCounts.get(a.fromEmail) ?? 0))
    .filter((m) => {
      if (seenSenders.has(m.fromEmail)) return false;
      seenSenders.add(m.fromEmail);
      return true;
    })
    .slice(0, size)
    .map((m) => ({
      ...m,
      why: `${m.why} · canary pick: ${senderCounts.get(m.fromEmail) ?? 0} mails from this sender in the archive`,
    }));

  const canary: TidyBatchRecord = {
    batchId: `canary-${Date.now().toString(36)}`,
    preparedAt: new Date().toISOString(),
    labelName: source.labelName,
    messages: picked,
  };
  batches.push(canary);
  saveBatches(batches);
  return canary;
}

/* ---------- Scale-up batch (owner, 2026-08-15) ---------------------- */

// Reference-worthy SENDER domains/keywords — excluded from Safe Noise even
// when Gmail calls them promotions (banks, crypto, insurers, airlines,
// booking platforms, health, housing, gov/legal). Conservative on purpose.
const REFERENCE_SENDER_RE = /(bank|santander|revolut|wise|n26|bunq|aib|boi|ptsb|westpac|anz|asb|kiwibank|banorte|nu\b|coinbase|binance|kraken|paypal|stripe|visa|mastercard|amex|insur|allianz|axa|vhi|laya|irish ?life|klm|ryanair|iberia|aerlingus|lufthansa|britishairways|ba\.com|easyjet|vueling|airnz|jetstar|qantas|airbnb|booking\.com|expedia|hotels?\.|sercotel|accor|hilton|marriott|hostel|trainline|irishrail|eurostar|renfe|hse\.ie|clinic|doctor|pharma|medic|dental|hospital|health|chiro|physio|osteo|therap|dermat|optic|vision ?express|practicehub|cliniko|jane\.app|occu|savills|daft|rent|estate|property|revenue|gov\.|welfare|immigration|garda|solicitor|legal|law\b|apple\.com|icloud|google\.com|microsoft|github|aws|amazon)/i;
const REFERENCE_SUBJECT_RE = REFERENCE_RE; // same retained-records patterns as lane logic
const HEALTH_RE = /\b(appointment|prescription|test results?|clinic|doctor|gp\b|dentist|vaccin|health|medical)\b/i;

export interface BatchAudit {
  batchId: string;
  count: number;
  senderGroups: { sender: string; domain: string; count: number; archiveVolume: number; reason: string }[];
  excluded: { sender: string; subject: string; reason: string }[];
}

/**
 * Prepare a larger Safe-Noise batch (≤ size, default 100). Every message
 * must pass ALL deterministic gates; every exclusion is recorded for audit.
 * Uses the archive index (sender frequency + Sent history) — no Gmail writes.
 */
export async function prepareScaleBatch(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string, size = 100): Promise<BatchAudit> {
  const index = env.index.getIndexedMessages();
  const senderCounts = new Map<string, number>();
  const sentToDomains = new Set<string>();
  const myThreads = new Set<string>();
  for (const m of index) {
    senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1);
    if (m.sentByMe) myThreads.add(m.threadId);
  }
  // Domains I have written TO — from the sent metadata's thread counterparts.
  for (const m of index) {
    if (myThreads.has(m.threadId) && !m.sentByMe) {
      sentToDomains.add(m.fromEmail.split("@")[1] ?? "");
    }
  }

  // Candidate pool: Gmail-categorized promotions in inbox, ≥7d, not starred/important.
  const pool: MessageMetadata[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 4 && pool.length < 300; page++) {
    const r = await listMessageIds(
      ctx,
      "in:inbox category:promotions older_than:7d -is:starred -is:important -label:xaviour-tidy-7d",
      100,
      pageToken,
    );
    pool.push(...(await fetchMetadataBatch(ctx, r.ids, myEmail)));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }

  const excluded: BatchAudit["excluded"] = [];
  const picked: TidyCandidate[] = [];
  const executedIds = new Set(loadBatches().filter((b) => b.executedAt && !b.undoneAt).flatMap((b) => b.messages.map((m) => m.id)));

  for (const m of pool) {
    if (picked.length >= size) break;
    if (executedIds.has(m.id)) continue;
    const domain = m.fromEmail.split("@")[1] ?? "";
    const labels = m.labelIds ?? [];
    const freq = senderCounts.get(m.fromEmail) ?? 0;
    const ageDays = Math.floor((Date.now() - Date.parse(m.receivedAt)) / 864e5);
    const reject = (reason: string) => excluded.push({ sender: m.fromName, subject: m.subject.slice(0, 60), reason });

    const userBlock = userRuleBlocks(env.prefs, m.fromEmail, "safe_noise");
    if (userBlock) { reject(userBlock); continue; }
    if (labels.includes("IMPORTANT") || labels.includes("STARRED")) { reject("Gmail important/starred"); continue; }
    if (myThreads.has(m.threadId)) { reject("Thread I have replied in — active conversation"); continue; }
    if (sentToDomains.has(domain)) { reject(`I have written to ${domain} — real relationship`); continue; }
    if (REFERENCE_SENDER_RE.test(m.fromEmail) || REFERENCE_SENDER_RE.test(m.fromName)) { reject("Reference-worthy sender (finance/travel/health/housing/legal/platform)"); continue; }
    if (REFERENCE_SUBJECT_RE.test(m.subject) || HEALTH_RE.test(m.subject)) { reject("Reference-worthy subject pattern"); continue; }
    if (!labels.includes("CATEGORY_PROMOTIONS")) { reject("Not Gmail-categorized promotion"); continue; }
    if (freq < 3) { reject(`Sender seen only ${freq}× — not clearly recurring bulk`); continue; }
    if (!m.hasListUnsubscribe && freq < 10) { reject("No List-Unsubscribe and low volume — not clearly bulk"); continue; }

    picked.push({
      id: m.id, threadId: m.threadId, sender: m.fromName, fromEmail: m.fromEmail,
      subject: m.subject, receivedAt: m.receivedAt, lane: "safe_noise",
      why: `Gmail promotion · ${ageDays}d old · ${freq} mails from sender in archive${m.hasListUnsubscribe ? " · List-Unsubscribe" : ""} · no reply/thread relationship · not important/starred`,
      proposedAction: `Add label "${TIDY_LABEL}" + archive. Reversible.`,
    });
  }

  const batch: TidyBatchRecord = {
    batchId: `tidy-${Date.now().toString(36)}`,
    preparedAt: new Date().toISOString(),
    labelName: TIDY_LABEL,
    messages: picked,
  };
  const batches = loadBatches().filter((b) => b.executedAt);
  batches.push(batch);
  saveBatches(batches);

  const groups = new Map<string, BatchAudit["senderGroups"][number]>();
  for (const c of picked) {
    const g = groups.get(c.fromEmail) ?? {
      sender: c.sender, domain: c.fromEmail.split("@")[1] ?? "", count: 0,
      archiveVolume: senderCounts.get(c.fromEmail) ?? 0, reason: c.why.replace(/^Gmail promotion · \d+d old · /, ""),
    };
    g.count += 1;
    groups.set(c.fromEmail, g);
  }
  return {
    batchId: batch.batchId,
    count: picked.length,
    senderGroups: [...groups.values()].sort((a, b) => b.count - a.count),
    excluded,
  };
}

/* ---------- Reference lane canary: ordinary receipts/invoices only --------- */

const RECEIPT_SUBJECT_RE = /\b(receipt|invoice|your order|order (confirmation|confirmed|#|no\.?|number)|payment (received|confirmation|confirmed|successful)|thank you for your (order|purchase|payment)|purchase confirmation|your purchase|tax invoice|billing statement)\b/i;
// Anything in these families is EXCLUDED from the receipts canary, per
// the owner (banking, security, gov/legal, health, housing, travel).
const RECEIPT_EXCLUDE_SENDER_RE = /(bank|santander|revolut|wise\.com|n26|bunq|aib|boi|ptsb|westpac|anz|asb|kiwibank|banorte|\bnu\b|coinbase|binance|kraken|paypal|visa|mastercard|amex|klarna|humm|insur|allianz|axa|vhi|laya|klm|ryanair|iberia|aerlingus|lufthansa|britishairways|ba\.com|easyjet|vueling|airnz|jetstar|qantas|airbnb|booking\.com|expedia|hotels?\.|hostel|trainline|irishrail|scotrail|eurostar|renfe|freenow|uber|bolt|amadeus|sabre|travelport|emd\b|hse\.ie|clinic|doctor|pharma|medic|dental|hospital|health|chiro|physio|osteo|therap|dermat|optic|vision ?express|practicehub|cliniko|jane\.app|occu|savills|daft|estate|property|revenue|gov\.|welfare|immigration|garda|solicitor|legal|law\b|accounts\.google|security|no-?reply@accounts)/i;
const RECEIPT_EXCLUDE_SUBJECT_RE = /\b(sign[- ]?in|log[- ]?in|password|security|verify|verification|statement|transfer|iban|refund|dispute|chargeback|flight|itinerary|booking|reservation|hotel|check[- ]?in|appointment|prescription|rent|lease|tenanc|visa|permit|residence|tax return|payslip|salary|subscription (will|has) (renew|expire)|action required|overdue|failed|declined|unpaid|due|complete your (order|purchase|checkout)|finish (your )?(order|checkout)|left in your (cart|basket)|cart)\b/i;

export interface ReceiptAudit {
  batchId: string;
  count: number;
  items: { sender: string; fromEmail: string; subject: string; receivedAt: string; why: string }[];
  excluded: { sender: string; subject: string; reason: string }[];
}

/** Prepare a ≤10 canary of clear receipts/invoices for "Xaviour/Reference". */
export async function prepareReceiptCanary(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string, size = 10): Promise<ReceiptAudit> {
  const index = env.index.getIndexedMessages();
  const senderCounts = new Map<string, number>();
  const myThreads = new Set<string>();
  for (const m of index) {
    senderCounts.set(m.fromEmail, (senderCounts.get(m.fromEmail) ?? 0) + 1);
    if (m.sentByMe) myThreads.add(m.threadId);
  }

  const pool: MessageMetadata[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 3 && pool.length < 200; page++) {
    const r = await listMessageIds(
      ctx,
      "in:inbox older_than:7d -is:starred -is:important -label:xaviour-tidy-7d {subject:receipt subject:invoice subject:order subject:payment subject:purchase}",
      100,
      pageToken,
    );
    pool.push(...(await fetchMetadataBatch(ctx, r.ids, myEmail)));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }

  const excluded: ReceiptAudit["excluded"] = [];
  const picked: TidyCandidate[] = [];
  const seenSenders = new Map<string, number>();
  for (const m of pool) {
    if (picked.length >= size) break;
    const labels = m.labelIds ?? [];
    const freq = senderCounts.get(m.fromEmail) ?? 0;
    const reject = (reason: string) => excluded.push({ sender: m.fromName, subject: m.subject.slice(0, 60), reason });

    const userBlock = userRuleBlocks(env.prefs, m.fromEmail, "reference");
    if (userBlock) { reject(userBlock); continue; }
    if (labels.includes("IMPORTANT") || labels.includes("STARRED")) { reject("Gmail important/starred"); continue; }
    if (myThreads.has(m.threadId)) { reject("Thread I replied in — active conversation"); continue; }
    if (RECEIPT_EXCLUDE_SENDER_RE.test(m.fromEmail) || RECEIPT_EXCLUDE_SENDER_RE.test(m.fromName)) { reject("Excluded family by sender (banking/security/gov/health/housing/travel)"); continue; }
    if (RECEIPT_EXCLUDE_SUBJECT_RE.test(m.subject)) { reject("Excluded family or outstanding-action language in subject"); continue; }
    if (!RECEIPT_SUBJECT_RE.test(m.subject)) { reject("Subject lacks clear receipt/invoice/order-confirmation language"); continue; }
    if (!(m.isFromNoReply || labels.includes("CATEGORY_UPDATES") || labels.includes("CATEGORY_PURCHASES") || freq >= 3)) { reject("Sender not clearly an automated merchant"); continue; }
    if ((seenSenders.get(m.fromEmail) ?? 0) >= 2) { reject("Sender cap (max 2 per sender in canary)"); continue; }

    seenSenders.set(m.fromEmail, (seenSenders.get(m.fromEmail) ?? 0) + 1);
    picked.push({
      id: m.id, threadId: m.threadId, sender: m.fromName, fromEmail: m.fromEmail,
      subject: m.subject, receivedAt: m.receivedAt, lane: "reference",
      why: `Receipt/invoice language in subject · automated merchant sender (${freq} mails in archive${m.isFromNoReply ? ", no-reply address" : ""}${labels.includes("CATEGORY_UPDATES") ? ", Gmail Updates" : ""}) · no reply/thread · not important/starred · no outstanding-action wording`,
      proposedAction: `Add label "${REFERENCE_LABEL}" + archive. Kept searchable; never deleted.`,
    });
  }

  const batch: TidyBatchRecord = {
    batchId: `ref-${Date.now().toString(36)}`,
    preparedAt: new Date().toISOString(),
    labelName: REFERENCE_LABEL,
    messages: picked,
  };
  const batches = loadBatches().filter((b) => b.executedAt);
  batches.push(batch);
  saveBatches(batches);
  return {
    batchId: batch.batchId,
    count: picked.length,
    items: picked.map((c) => ({ sender: c.sender, fromEmail: c.fromEmail, subject: c.subject, receivedAt: c.receivedAt, why: c.why })),
    excluded,
  };
}

export function getPendingBatch(): TidyBatchRecord | null {
  return loadBatches().find((b) => !b.executedAt && !b.undoneAt) ?? null;
}

/** Executes ONE prepared batch after explicit approval. Label + archive only. */
export async function executeBatch(ctx: GoogleAccountContext, env: PipelineEnv, batchId: string): Promise<TidyBatchRecord> {
  const batches = loadBatches();
  const batch = batches.find((b) => b.batchId === batchId);
  if (!batch) throw new Error(`Batch ${batchId} not found`);
  if (batch.executedAt) throw new Error(`Batch ${batchId} already executed`);
  if (batch.messages.length === 0 || batch.messages.length > MAX_BATCH) {
    throw new Error(`Batch size ${batch.messages.length} outside the allowed 1–${MAX_BATCH}`);
  }
  const labelId = await ensureLabel(ctx, batch.labelName);
  const ids = batch.messages.map((m) => m.id);
  for (let i = 0; i < ids.length; i += 50) {
    await batchModifyLabels(ctx, ids.slice(i, i + 50), [labelId], ["INBOX"]);
  }
  batch.labelId = labelId;
  batch.executedAt = new Date().toISOString();
  saveBatches(batches);
  // Keep the index truthful immediately (myEmail irrelevant here: none of
  // these ids are sent mail, so sentByMe stays false either way).
  await env.index.refreshIndexedIds(ctx, ids, "").catch(() => undefined);
  return batch;
}

/** One-off reconciliation: re-read metadata for every executed batch's ids. */
export async function reconcileExecuted(ctx: GoogleAccountContext, env: PipelineEnv, myEmail: string): Promise<number> {
  const ids = loadBatches().filter((b) => b.executedAt).flatMap((b) => b.messages.map((m) => m.id));
  await env.index.refreshIndexedIds(ctx, [...new Set(ids)], myEmail);
  return ids.length;
}

/** Full recovery: re-add INBOX, remove the Xaviour label. */
export async function undoBatch(ctx: GoogleAccountContext, batchId: string): Promise<TidyBatchRecord> {
  const batches = loadBatches();
  const batch = batches.find((b) => b.batchId === batchId);
  if (!batch?.executedAt || !batch.labelId) throw new Error(`Batch ${batchId} not executed — nothing to undo`);
  const ids = batch.messages.map((m) => m.id);
  for (let i = 0; i < ids.length; i += 50) {
    await batchModifyLabels(ctx, ids.slice(i, i + 50), ["INBOX"], [batch.labelId]);
  }
  batch.undoneAt = new Date().toISOString();
  saveBatches(batches);
  return batch;
}

export const TIDY_LABELS = { TIDY_LABEL, REFERENCE_LABEL };
