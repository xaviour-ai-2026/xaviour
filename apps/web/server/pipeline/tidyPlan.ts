/**
 * Tidy plan (product pass 2026-09-06): ONE historical clean-up, summarised the
 * way the user thinks about it —
 *   Ready to clean  = inbox messages the engine rates HIGH safe noise right now
 *                     (promotions / newsletters / expired offers) + recurring senders
 *   Protected       = what the same engine keeps out of the clean-up, by consequence
 *                     (records, financial, security, travel, renewals, conversations…)
 * Every number comes from tidyEligibility.ts — the predicate the job snapshots and
 * the gate re-checks — so the card, the job and the write agree by construction.
 * Split out of buildSnapshot.ts (size ceiling). Pure: no I/O.
 */
import type { TidyPlan, RecurringNoise, TidyProtectedGroup } from "@xaviour/core/schemas";
import type { IndexedMessage } from "./indexer";
import { summarizeCleanup, type DecisionContext, type ProtectedKey } from "./tidyEligibility";
import { tr } from "../i18n/context";
// Sample subjects in the cleanup breakdown are masked like every card title (addresses, amounts, long numbers).
import { maskTitle } from "../../../../vnext/src/clientProjection.ts";

const PROTECTED_ORDER: ProtectedKey[] = ["records", "financial", "security", "travel", "renewals", "conversations", "current", "other"];

/** Recurring-sender treatment: a learned rule files it quietly; otherwise the clean-up archives what is ready and leaves the rest. */
function treatmentFor(fromEmail: string, ready: number, held: number, dc: DecisionContext): RecurringNoise["treatment"] {
  if (dc.base.prefs?.forcedLane(fromEmail) === "safe_noise") return "quietly_filed";
  return ready > 0 && ready >= held ? "ready" : "left_alone";
}

export function buildTidyPlan(index: IndexedMessage[], dc: DecisionContext, continuousTidy = false): TidyPlan {
  // Display labels only — clients key off `key` / `tidyId`, so localizing them is safe.
  const L = tr().engine.tidyPlan;
  const inInbox = index.filter((m) => m.inInbox);
  const { eligible, protectedCounts } = summarizeCleanup(inInbox, dc);
  const counts = { promotions: 0, newsletters: 0, expired: 0 };
  const bySender = new Map<string, { name: string; email: string; ready: number; held: number; subjects: string[] }>();
  const senderRow = (m: IndexedMessage) => {
    const k = m.fromEmail.toLowerCase();
    const s = bySender.get(k) ?? { name: m.fromName || m.fromEmail, email: k, ready: 0, held: 0, subjects: [] as string[] };
    bySender.set(k, s);
    return s;
  };
  for (const { m, category } of eligible) { counts[category]++; const s = senderRow(m); s.ready++; if (s.subjects.length < 2 && m.subject) s.subjects.push(maskTitle(m.subject)); }
  // Historical volume per sender counts every inbox message from them, held ones included.
  const readyIds = new Set(eligible.map((e) => e.m.id));
  for (const m of inInbox) if (!m.sentByMe && !readyIds.has(m.id) && bySender.has(m.fromEmail.toLowerCase())) senderRow(m).held++;

  const senders = [...bySender.values()].sort((a, b) => b.ready + b.held - (a.ready + a.held));
  const categories = (Object.keys(counts) as (keyof typeof counts)[]).filter((k) => counts[k] > 0).map((k) => ({ key: k, label: L.category[k], count: counts[k] }));
  const examples = senders.slice(0, 5).map((s) => s.name);
  const recurring: RecurringNoise[] = senders
    .filter((s) => s.ready + s.held >= 5)
    .slice(0, 8)
    .map((s) => ({ sender: s.name, count: s.ready + s.held, treatment: treatmentFor(s.email, s.ready, s.held, dc) }));
  const protectedGroups: TidyProtectedGroup[] = PROTECTED_ORDER.filter((k) => protectedCounts[k] > 0).map((k) => ({ key: k, label: L.protected[k], count: protectedCounts[k] }));

  const noise = eligible.length;
  const rows = [
    { tidyId: "t-safe-noise", n: noise, status: "safe" as const, glyph: "🧹", tone: "green" as const, title: L.safeNoise.title, detail: L.safeNoise.detail },
    { tidyId: "t-protected", n: protectedGroups.reduce((a, g) => a + g.count, 0), status: "watching" as const, glyph: "🛡", tone: "violet" as const, title: L.protectedRow.title, detail: L.protectedRow.detail },
  ].filter((r) => r.n > 0);

  return {
    itemsUnderstood: index.length,
    safeToTidy: noise,
    items: rows.map(({ n, ...r }) => ({ ...r, title: `${r.title} (${n})`, done: false })),
    categories, examples, recurring, protectedGroups, continuousTidy,
    // The breakdown the owner reviews before approving: the senders with the most ready, two subjects each. Release 110:
    // 60 senders (was 15), so the Clean up tab shows what the count is made of; what is eligible is unchanged.
    batch: senders.filter((s) => s.ready > 0).sort((a, b) => b.ready - a.ready).slice(0, 60).map((s) => ({ sender: s.name, count: s.ready, subjects: s.subjects })),
  };
}
