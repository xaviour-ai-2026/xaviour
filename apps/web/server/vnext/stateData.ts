/**
 * The production data path for /vnext: vNext durable state (proposed 0017, vnext/src/state/pgStateStore.ts), selected
 * only when its tables exist. Until 0017 is applied (nowhere today), data.ts keeps reading the local shadow tables.
 *   load     everything stored for the session's own user (RLS on tenant AND user), rebuilt by deterministic replay
 *   journal  each decision or correction the API applied, appended right after it (append-only; replayed on rebuild)
 *   live     a Live Now "Understood", kept so the same item never returns after a restart
 *   sends    the write-ahead send record the engine port needs (it refuses to send without one)
 * If a journal write fails, the caller drops the cached system: the next read rebuilds from what IS stored, so memory
 * never claims a decision the database does not have.
 */
import { randomUUID } from "node:crypto";
import { cardDigest, journalEntryFor, rebuild, situationKeyOf, type IdMap } from "../../../../vnext/src/state/durable.ts";
import { PgStateStore } from "../../../../vnext/src/state/pgStateStore.ts";
import { restoreLease } from "../../../../vnext/src/api/storedSystem.ts";
import { resolvedItemsOf } from "../../../../vnext/src/liveNow.ts";
import type { DurableSend } from "../../../../vnext/src/state/durable.ts";
import { getLiveConfirmation, getProposal, listExecutionsForProposal } from "../actions/repository";
import type { SendPlan } from "../../../../vnext/src/api/sendPort.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import { withTenantTransaction } from "../db";
import type { AuthenticatedUser } from "../identity";
import { reconcileFor } from "./gate";
import { islandFor } from "./briefShadow";
import type { SendJournal } from "./engineSendPort";

/** This process, as the owner of a send it is driving (a claim expires after two minutes if the process dies). */
const CLAIM_OWNER = `vnext-${process.pid}-${randomUUID().slice(0, 8)}`;

/** What a system built from durable state carries, so the binding can journal against it. */
export interface DurableBinding { ids: IdMap; maxSeq: number }

let present: boolean | null = null;
/** Whether the 0017 tables exist in this database. Checked once per process (a migration means a new task). */
export async function stateTablesPresent(user: AuthenticatedUser): Promise<boolean> {
  if (present === null) present = await withTenantTransaction(user, async ({ client }) => (await client.query("SELECT to_regclass('public.vnext_event_log') IS NOT NULL AS ok")).rows[0].ok === true);
  return present;
}
/** Test seam. */
export function setStateTablesPresentForTests(v: boolean | null): void { present = v; }

const sessionOf = (u: AuthenticatedUser) => ({ tenantId: u.tenantId, userId: u.userId });
const withStore = <T>(user: AuthenticatedUser, fn: (s: PgStateStore) => Promise<T>) => withTenantTransaction(user, ({ client }) => fn(new PgStateStore(client, sessionOf(user))));

export async function stateFingerprint(user: AuthenticatedUser): Promise<string> { return withStore(user, (s) => s.fingerprint()); }

/**
 * td78: put the stored freshness back on a CACHED system (one query): the fingerprint ignores freshness timestamps, so a
 * background renewal ("Gmail checked 15:11") reaches a warm Dock without a rebuild. Only accounts the system already
 * holds a lease for (its enrolled accounts) — exactly what a rebuild would restore.
 */
export async function refreshFreshness(user: AuthenticatedUser, sys: Sys): Promise<void> {
  for (const src of await withStore(user, (s) => s.loadSources())) {
    if (src.source === "gmail" && sys.leases.get(src.accountId)) restoreLease(sys, src.accountId, src.cursor);
  }
}

/** The user's system from durable state. Null when the user has no enrolled account. */
export async function loadFromState(user: AuthenticatedUser, now: string, opts: { settleSends?: boolean } = {}): Promise<{ sys: Sys; durable: DurableBinding; fingerprint: string; recheckAt: number | null } | null> {
  // Sends left mid-way are settled from the engine's records first, so a provable outcome never stays a hold. A
  // background build (release 101 follow-up, data.ts) runs outside the user lock and writes nothing: it skips this step,
  // and the build is only adopted if nothing stored changed meanwhile.
  const t0 = Date.now();
  if (opts.settleSends !== false) {
    const sends = await withStore(user, (s) => s.loadSends());
    await reconcileSends(user, sends, { reconcileSend: (id, change) => withStore(user, (s) => s.reconcileSend(id, change)) }, ENGINE_READS, Date.parse(now));
  }
  // The statements of one load see one moment: if anything was written meanwhile (another task), read again once.
  let fingerprint = await stateFingerprint(user);
  let state = await withStore(user, (s) => s.loadUserState());
  const after = await stateFingerprint(user);
  if (after !== fingerprint) { fingerprint = after; state = await withStore(user, (s) => s.loadUserState()); }
  if (!state.accounts.length) return null;
  const t1 = Date.now();
  const r = rebuild(state, { now, reconcile: reconcileFor(user), island: islandFor(user) }); // versions are stable per Situation (state/durable.ts)
  // Content-free: where a cold load spends its time (the 12 s first read after a refresh, 24 Oct): queries vs the in-memory rebuild.
  // Release 103 (XAV-71): and inside the rebuild (event loop, journal replay, final processing, versions, island).
  const ms = r.report.ms;
  console.log(`[vnext] cold load${opts.settleSends === false ? " (background)" : ""} queries=${t1 - t0}ms rebuild=${Date.now() - t1}ms${ms ? ` [events=${ms.events} journal=${ms.journal} (catch-up ${ms.catchup}) pending=${ms.pending} versions=${ms.versions} island=${ms.island}]` : ""} events=${state.events.length} actions=${state.actions.length} readings=${state.readings.length} evidence=${state.evidence.length} situations=${r.sys.store.all(state.session).length}`);
  // Content-free: which journal entries the replay refused, by reason, so a dropped decision is never silent.
  if (r.report.skipped.length) console.warn(`[vnext] rebuild skipped ${r.report.skipped.length} journal entr${r.report.skipped.length === 1 ? "y" : "ies"}: ${[...new Set(r.report.skipped.flatMap((x) => x.reasons))].join(",")}`);
  // A send still claimed by some process cannot be reconciled yet: the cache must not outlive that claim.
  const claims = state.sends.filter((x) => (x.status === "sending" || x.status === "unknown") && x.claimUntil && Date.parse(x.claimUntil) > Date.parse(now)).map((x) => Date.parse(x.claimUntil!));
  // A background build settles nothing (review of 102): a send it could have settled makes the system due at once, so
  // the next request reloads it under the lock, settling first, exactly as before.
  const unsettled = opts.settleSends === false && state.sends.some((x) => (x.status === "sending" || x.status === "unknown") && !(x.claimUntil && Date.parse(x.claimUntil) > Date.parse(now)));
  if (unsettled) claims.push(Date.parse(now));
  return { sys: r.sys, durable: { ids: r.ids, maxSeq: r.maxSeq }, fingerprint, recheckAt: claims.length ? Math.min(...claims) : null };
}

/** The engine's own records, read-only. */
export interface EngineReads { listExecutionsForProposal: typeof listExecutionsForProposal; getProposal: typeof getProposal; getLiveConfirmation: typeof getLiveConfirmation }
const ENGINE_READS: EngineReads = { listExecutionsForProposal, getProposal, getLiveConfirmation };

/**
 * Sends left mid-way (a crash, a lost claim, a final write that failed) are settled from the ENGINE's records, never
 * guessed. A record another process may still be driving (claim not yet expired) is left alone.
 *   send ran (SUCCEEDED)                                   -> executed (no hold; its echo links later)
 *   send can no longer run: failed, or never started with the engine proposal expired and no live confirmation left,
 *   or no send proposal at all                             -> failed, RECONCILED_NOT_SENT (the reply can be approved again)
 *   started with an unknown outcome                        -> stays held: only the user can tell (checking Sent)
 * An engine read that fails leaves the record as it is (held) and is logged: it never fails the page.
 * Returns how many records changed.
 */
export async function reconcileSends(user: AuthenticatedUser, sends: DurableSend[], writer: { reconcileSend: PgStateStore["reconcileSend"] }, reads: EngineReads, nowMs: number): Promise<number> {
  let changed = 0;
  for (const s of sends.filter((x) => (x.status === "sending" || x.status === "unknown") && !(x.claimUntil && Date.parse(x.claimUntil) > nowMs))) {
    try {
      let change: Parameters<PgStateStore["reconcileSend"]>[1] | null = null;
      if (!s.sendProposalId) change = { status: "failed", reason: "RECONCILED_NOT_SENT" };
      else {
        const execs = await reads.listExecutionsForProposal(user, s.sendProposalId);
        const ok = execs.find((e) => e.state === "SUCCEEDED");
        const inDoubt = execs.some((e) => e.state === "RESERVED" || e.state === "EXTERNAL_STARTED" || e.state === "UNKNOWN_NEEDS_RECONCILE");
        if (ok) {
          const messageId = (ok.googleResourceRef as { messageId?: string } | null)?.messageId;
          change = { status: "executed", ...(messageId ? { sentMessageId: messageId } : {}) };
        } else if (!inDoubt) {
          // Failed executions: not sent. Never started: only once it can no longer start (proposal expired or gone,
          // and no live confirmation that a stalled process could still consume).
          const neverRan = execs.length === 0;
          const p = neverRan ? await reads.getProposal(user, s.sendProposalId) : null;
          const confirmable = neverRan && p ? (await reads.getLiveConfirmation(user, s.sendProposalId)) !== null : false;
          if (!neverRan || ((!p || Date.parse(p.expiresAt) < nowMs) && !confirmable)) change = { status: "failed", reason: "RECONCILED_NOT_SENT" };
        }
      }
      if (change && (await writer.reconcileSend(s.id, change))) changed++;
    } catch (err) {
      console.warn(`[vnext] send reconciliation deferred: ${err instanceof Error ? err.name : typeof err}`);
    }
  }
  return changed;
}

/** The card as the user saw it before acting (null when it is not journaled state). */
export function digestBefore(sys: Sys, situationId: string): string | null { return cardDigest(sys, situationId); }

/** Narrow writer interface, so the journaling rules are testable without a database. */
export interface JournalWriter {
  appendAction: PgStateStore["appendAction"]; recordLiveResolution: PgStateStore["recordLiveResolution"];
}
/** Memory rules from the Dock's buttons (server/vnext/memoryFromFeedback.ts), over PgStateStore. */
export const pgMemoryWriter = (user: AuthenticatedUser) => ({
  briefKindOf: (ids: string[]) => withStore(user, (s) => s.briefKindOf(ids)),
  addMemoryRule: (r: { senderDomain: string; kind: string; situationKey: string | null }) => withStore(user, (s) => s.addMemoryRule(r)),
  revokeMemoryRulesFrom: (key: string) => withStore(user, (s) => s.revokeMemoryRulesFrom(key)),
});
export const pgWriter = (user: AuthenticatedUser): JournalWriter => ({
  appendAction: (a) => withStore(user, (s) => s.appendAction(a)),
  recordLiveResolution: (l) => withStore(user, (s) => s.recordLiveResolution(l)),
});

/**
 * After the API applied a POST (status 200): what must be durable. Decisions and corrections the journal keeps are
 * appended with the card version the user acted on and the newest event their canvas included; a Live Now resolution
 * is kept as such. Sends are journaled by the engine port itself. Returns false when nothing needed writing.
 */
export async function journalApplied(writer: JournalWriter, sys: Sys, durable: DurableBinding, verb: "decision" | "correction", situationId: string, body: Record<string, unknown>, digestBefore: string | null): Promise<boolean> {
  if (verb === "decision" && body.action === "resolve_live") {
    const key = situationKeyOf(sys, durable.ids, situationId);
    const item = resolvedItemsOf(sys, situationId).sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? ""))[0];
    if (!key || !item?.resolvedAt) return false;
    await writer.recordLiveResolution({ situationKey: key, kind: item.kind, expiresAt: item.expiresAt, resolvedAt: item.resolvedAt });
    return true;
  }
  const entry = journalEntryFor(sys, durable.ids, durable.maxSeq, situationId, verb, body, Number(body.version), digestBefore);
  if (!entry) return false;
  await writer.appendAction(entry);
  return true;
}

/** The engine port's write-ahead record, over PgStateStore. The anchor and Situation are named by durable ids. */
export function pgSendJournal(user: AuthenticatedUser, sys: Sys, durable: DurableBinding): SendJournal {
  return {
    begin: async (plan: SendPlan) => {
      const anchor = durable.ids.toDurable.get(plan.anchorEventId);
      const situationKey = situationKeyOf(sys, durable.ids, plan.situationId);
      if (!anchor || !situationKey) throw new Error("vnext send journal: the reply's anchor is not stored");
      const s = await withStore(user, (st) => st.beginSend({ accountId: plan.accountId, situationKey, anchorEventId: anchor, contentHash: plan.contentHash, contextVersion: plan.contextVersion }));
      return { id: s.id, status: s.status, draftProposalId: s.draftProposalId, sendProposalId: s.sendProposalId };
    },
    claim: (id) => withStore(user, (st) => st.claimSend(id, CLAIM_OWNER)),
    update: (id, change) => withStore(user, (st) => st.updateSend(id, change, CLAIM_OWNER)),
  };
}
