/**
 * Backlog indexer — a metadata-only inventory of the whole mailbox.
 * Design constraints (owner, 2026-08-14):
 *  - never pushes 3,000+ full emails through anything; headers only
 *  - bounded batches, resumable via pageToken persisted between syncs
 *  - after the initial pass, incremental history.list instead of rescans
 *  - persists NO raw bodies — only headers + a deterministic category
 * Phase 2: persistence flows through an injected DomainStore (StateStore.index,
 * per user + Google account) — Postgres by default, legacy JSON with
 * XAVIOUR_STATE=json. The resume cursor / history anchor ride along on the
 * saved object — both adapters keep them since Phase C (sync_state.meta holds
 * the inventory page token, sync_state.history_id the incremental anchor), so a
 * restart resumes the historical inventory instead of re-listing newest mail.
 */
import type { IndexFile, IndexStore } from "../state/stateStore";
import { AUTOMATED_LOCALPART_RE } from "../google/automatedSender";
import {
  fetchHistorySince,
  fetchMetadataBatch,
  listMessageIds,
  type MessageMetadata,
} from "../google/gmail";
import { COMMERCIAL_RE } from "./semantics";
import type { GoogleAccountContext } from "../google/accountContext";

/** Deterministic, metadata-only category. Body-level nuance comes later. */
export type MetaCategory =
  | "human" // real person — candidate for Today/Review/Waiting (needs body)
  | "commercial" // renewal / upcoming charge / deadline / price change — proactive signal, never noise (needs body)
  | "newsletter"
  | "promo"
  | "notification"
  | "signal_candidate" // OTP / travel / booking wording in the subject
  | "sent";

export interface IndexedMessage extends MessageMetadata {
  category: MetaCategory;
  /** Loaded from a row whose Gmail labels were never captured (pre-0020): refetched in bounded steps, never guessed. */
  labelsMissing?: boolean;
}

/** In-memory shape: the persisted IndexFile plus the sync cursors. */
interface IndexState extends IndexFile {
  /** Resume cursor for the initial full inventory; undefined once complete. */
  pageToken?: string;
  historyId?: string;
  items: Record<string, IndexedMessage>;
}

const PAGE_SIZE = 100;
const PAGES_PER_SYNC = 5; // ≤500 metadata fetches per refresh — bounded work
/** Inbox rows whose labels were never captured: refetched this many per sync (2026-10-08), oldest-known first. */
const LABEL_BACKFILL_PER_SYNC = 300;

const PROMO_RE = /\b(sale|% off|discount|deal|offer|voucher|promo|last chance|don'?t miss)\b/i;
const SIGNAL_RE = /\b(verification|security code|one[- ]?time|otp|flight|boarding|itinerary|reservation|booking|confirmation number|e-?tickets?|tickets? for|coach|bus|train|rail|ferry)\b/i;
// Security notifications are notifications, not signals and never "human".
const SECURITY_RE = /\b(sign[- ]?in|log[- ]?in|login|account activity|new device|security alert|password (changed|reset)|terms of (use|service))\b/i;
// Company mailbox local-parts — shared with the Gmail adapter's isFromNoReply (automatedSender.ts).
const FREEMAIL_RE = /@(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|proton|protonmail|gmx|web)\./i;

/** Is this sender a real person, not a brand/bot? Deterministic, header-only. */
function isHumanSender(m: MessageMetadata): boolean {
  if (m.isFromNoReply || m.hasListUnsubscribe) return false;
  const local = m.fromEmail.split("@")[0] ?? "";
  if (AUTOMATED_LOCALPART_RE.test(local)) return false;
  if (/\(via /i.test(m.fromName)) return false; // "X (via Kit/Substack/…)"
  // People have multi-word names ("Olivia O'Gorman"); brands usually don't
  // ("Airbnb", "Coinbase") — a personal freemail address also counts.
  const nameLooksPersonal = /\s/.test(m.fromName.trim()) && m.fromName !== m.fromEmail;
  return nameLooksPersonal || FREEMAIL_RE.test(m.fromEmail);
}

/**
 * Header-only classification. LAYER 1 is Gmail's own categorization
 * (CATEGORY_* labels — years of Google's classifier, free); our heuristics
 * are LAYER 2 for mail Gmail leaves uncategorized. Older cached items may
 * lack labelIds and simply fall through to layer 2.
 */
export function classifyMetadata(m: MessageMetadata): MetaCategory {
  if (m.sentByMe) return "sent";
  if (SECURITY_RE.test(m.subject)) return "notification";
  if (SIGNAL_RE.test(m.subject)) return "signal_candidate";
  // Consequential commercial notices are surfaced, not tidied (2026-09-06); marketing bait stays marketing.
  if (COMMERCIAL_RE.test(m.subject) && !PROMO_RE.test(m.subject)) return "commercial";

  const labels = m.labelIds ?? [];
  if (labels.includes("CATEGORY_PROMOTIONS")) return "promo";
  if (labels.includes("CATEGORY_SOCIAL") || labels.includes("CATEGORY_FORUMS")) return "newsletter";
  if (labels.includes("CATEGORY_UPDATES")) return "notification";
  if (labels.includes("CATEGORY_PERSONAL")) {
    return isHumanSender(m) ? "human" : "notification";
  }

  if (m.hasListUnsubscribe && PROMO_RE.test(m.subject)) return "promo";
  if (m.hasListUnsubscribe) return "newsletter";
  if (m.isFromNoReply) return "notification";
  // A receipt-like subject files a MACHINE sender as a notification; a person's "Invoice March" is still their message
  // (mirrors vnext/src/shadow/prefilter.ts; the parity test keeps the two in step).
  return isHumanSender(m) ? "human" : "notification";
}

export interface IndexProgress {
  indexedCount: number;
  totalEstimate: number;
  complete: boolean;
  /** Incremental anchor — lets caches (sender profiles) know the index moved. */
  historyId?: string;
}

/**
 * Per-user (+account) index handle over the injected store. env.ts loads the
 * persisted IndexFile once and constructs this; saves are write-behind.
 */
export class MailIndex {
  private state: IndexState;
  private q: Promise<void> = Promise.resolve();
  private store: IndexStore;
  /** Ids changed since the last persist — what a delta save writes (2026-09-06). */
  private dirty = new Set<string>();
  /** Ids forgotten since the last persist — what a delta save deletes. */
  private removed = new Set<string>();
  /** Inbox ids first seen by the incremental sync since the last drain — continuous Tidy's input. */
  private fresh = new Set<string>();
  /** Ids whose read was throttled past every retry — retried at the start of the next pass (2026-09-23). */
  private deferred = new Set<string>();

  constructor(store: IndexStore, loaded: IndexFile | null) {
    this.store = store;
    this.state = loaded
      ? { ...loaded, items: (loaded.items ?? {}) as Record<string, IndexedMessage> }
      : { version: 1, complete: false, totalEstimate: 0, items: {} };
    // Categories are a pure function of stored headers — recompute on load so
    // rule improvements apply to the whole backlog without any refetch. Only a
    // row whose category actually changed is dirty (a classifier change after
    // a deploy re-persists exactly the rows it touched, nothing more).
    for (const m of Object.values(this.state.items)) {
      const category = classifyMetadata(m);
      if (category !== m.category) { m.category = category; this.dirty.add(m.id); }
    }
  }

  /**
   * Write-behind persist. With a delta-capable store only the rows ingested
   * since the last persist are written (typically ≤300 per sync, ≤50 per Tidy
   * batch) instead of the whole ~5,000-row index; the counters always go. A
   * failed delta puts its ids back so the next persist retries them.
   */
  private persist(): void {
    if (this.store.saveDelta) {
      const ids = [...this.dirty];
      const removals = [...this.removed];
      this.dirty.clear();
      this.removed.clear();
      const upserts = ids.map((id) => ({ ...this.state.items[id]! }));
      // The cursors travel with every delta so a restart resumes the historical walk (Phase C).
      const delta = { version: this.state.version, complete: this.state.complete, totalEstimate: this.state.totalEstimate, pageToken: this.state.pageToken, historyId: this.state.historyId, upserts, removals };
      this.q = this.q.then(() => this.store.saveDelta!(delta)).catch((err) => {
        for (const id of ids) if (this.state.items[id]) this.dirty.add(id);
        for (const id of removals) this.removed.add(id);
        console.error("index save failed:", err);
      });
      return;
    }
    // The cursors ride along on the saved object; adapters keep what their schema holds.
    this.dirty.clear();
    this.removed.clear();
    const snapshot: IndexFile = { ...this.state, items: { ...this.state.items } };
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("index save failed:", err));
  }

  /** Test seam: how many rows the next persist would write / delete. */
  pendingWrites(): number { return this.dirty.size; }
  pendingRemovals(): number { return this.removed.size; }

  /**
   * Forget messages Gmail no longer has (history `messagesDeleted`, or a
   * refetch that came back 404). Removed from memory now, deleted from
   * message_refs on the next persist — the index never retains a ref for a
   * message the mailbox has purged.
   */
  private forget(ids: string[]): void {
    for (const id of ids) {
      if (!this.state.items[id]) continue;
      delete this.state.items[id];
      this.dirty.delete(id);
      this.removed.add(id);
    }
  }

  /**
   * Refetch known ids; whichever Gmail no longer returns (404) is forgotten. A read that was
   * throttled past every retry is neither ingested nor forgotten: it is deferred to the next pass.
   */
  private async refetch(ctx: GoogleAccountContext, ids: string[], myEmail: string, trackFresh = false): Promise<void> {
    const throttled = new Set<string>();
    const metas = await fetchMetadataBatch(ctx, ids, myEmail, { onThrottled: (id) => throttled.add(id) });
    this.ingest(metas, trackFresh);
    const returned = new Set(metas.map((m) => m.id));
    this.forget(ids.filter((id) => !returned.has(id) && !throttled.has(id)));
    for (const id of throttled) this.deferred.add(id);
    if (throttled.size > 0) console.warn(`[index] ${throttled.size} read(s) throttled — deferred to the next sync`);
  }
  /** Test seam: ids waiting for a retry after a throttled read. */
  deferredIds(): string[] { return [...this.deferred]; }
  /** Inbox rows still carrying no captured labels (what the next sync backfills first). */
  labelsMissingIds(): string[] { return Object.values(this.state.items).filter((m) => m.labelsMissing && m.inInbox && !m.sentByMe).map((m) => m.id); }
  /**
   * Backfill (0020): inbox rows loaded without Gmail labels are refetched, bounded per sync, so the preview and the job
   * snapshot see the same category signals the live gate does. A throttled read is deferred like any other.
   */
  private async backfillLabels(ctx: GoogleAccountContext, myEmail: string): Promise<void> {
    const ids = this.labelsMissingIds().slice(0, LABEL_BACKFILL_PER_SYNC);
    if (ids.length === 0) return;
    await this.refetch(ctx, ids, myEmail);
    console.log(`[index] labels backfilled for ${ids.length} inbox row(s); ${this.labelsMissingIds().length} remaining`);
  }
  flush(): Promise<void> { return this.q; }

  getProgress(): IndexProgress {
    return {
      indexedCount: Object.keys(this.state.items).length,
      totalEstimate: Math.max(this.state.totalEstimate, Object.keys(this.state.items).length),
      historyId: this.state.historyId,
      complete: this.state.complete,
    };
  }

  /** Refresh specific ids' metadata (used after Tidy executes/undoes a batch). */
  async refreshIndexedIds(ctx: GoogleAccountContext, ids: string[], myEmail: string): Promise<void> {
    if (ids.length === 0) return;
    await this.refetch(ctx, ids.slice(0, 300), myEmail);
    this.persist();
  }

  getIndexedMessages(): IndexedMessage[] {
    return Object.values(this.state.items).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }

  private ingest(metas: MessageMetadata[], trackFresh = false): void {
    for (const m of metas) {
      if (trackFresh && !this.state.items[m.id] && m.inInbox && !m.sentByMe) this.fresh.add(m.id);
      // Fresh metadata carries Gmail's labels: a row ingested here is never "labels missing" again.
      this.state.items[m.id] = { ...m, category: classifyMetadata(m) };
      this.dirty.add(m.id);
    }
  }

  /** New inbox arrivals since the last call (incremental sync only — never the initial backlog). */
  drainNewInboxIds(): string[] {
    const ids = [...this.fresh];
    this.fresh.clear();
    return ids;
  }

  /**
   * Advance the index one bounded step. Initial pass: up to PAGES_PER_SYNC
   * pages of the full "in:anywhere" inventory, resuming from the saved cursor.
   * After completion: incremental history.list only.
   */
  async advanceIndex(ctx: GoogleAccountContext, myEmail: string, currentHistoryId: string): Promise<IndexProgress> {
    const s = this.state;
    // Reads a previous pass had to defer come first, bounded; still throttled → deferred again.
    if (this.deferred.size > 0) {
      const retry = [...this.deferred].slice(0, 300);
      for (const id of retry) this.deferred.delete(id);
      await this.refetch(ctx, retry, myEmail, true);
    }

    if (!s.complete) {
      for (let page = 0; page < PAGES_PER_SYNC; page++) {
        let listed: Awaited<ReturnType<typeof listMessageIds>>;
        try {
          listed = await listMessageIds(ctx, "in:anywhere -in:spam -in:trash", PAGE_SIZE, s.pageToken);
        } catch (e) {
          // A persisted cursor can outlive what Gmail accepts. A 400 on a stored token restarts the walk from
          // page one (known ids are skipped, so only the listing repeats) instead of failing every sync.
          if (!s.pageToken || !(e instanceof Error && /\(400\)/.test(e.message))) throw e;
          console.warn("[index] stored inventory cursor rejected (400) — restarting the inventory walk");
          s.pageToken = undefined;
          continue;
        }
        const { ids, nextPageToken, resultSizeEstimate } = listed;
        if (resultSizeEstimate > 0 && !s.pageToken) s.totalEstimate = resultSizeEstimate;
        const unknown = ids.filter((id) => !s.items[id]);
        const throttled = new Set<string>();
        if (unknown.length > 0) this.ingest(await fetchMetadataBatch(ctx, unknown, myEmail, { onThrottled: (id) => throttled.add(id) }));
        if (throttled.size > 0) {
          // Gmail is pushing back: keep what was read, leave the cursor ON this page so the next sync
          // re-lists it (one list call; known ids are not fetched again) and stop this pass early.
          console.warn(`[index] inventory page throttled (${throttled.size} of ${unknown.length} reads) — resuming here next sync`);
          break;
        }
        s.pageToken = nextPageToken;
        if (!nextPageToken) {
          s.complete = true;
          s.historyId = currentHistoryId; // incremental anchor starts here
          break;
        }
      }
      this.persist();
      return this.getProgress();
    }

    // Incremental: only what changed since the stored anchor.
    if (s.historyId) {
      const delta = await fetchHistorySince(ctx, s.historyId);
      if (delta === null) {
        // Anchor expired — re-inventory recent mail only, never the full backlog.
        const { ids } = await listMessageIds(ctx, "newer_than:7d", 200);
        const unknown = ids.filter((id) => !s.items[id]);
        if (unknown.length > 0) this.ingest(await fetchMetadataBatch(ctx, unknown, myEmail));
        s.historyId = currentHistoryId;
      } else {
        // Refetch EVERY changed id (new or relabelled) so inbox/unread/label
        // state stays truthful; bounded by what history reports.
        if (delta.changedIds.length > 0) await this.refetch(ctx, delta.changedIds.slice(0, 300), myEmail, true);
        this.forget(delta.deletedIds);
        s.historyId = delta.newHistoryId;
      }
    } else {
      s.historyId = currentHistoryId;
    }
    await this.backfillLabels(ctx, myEmail);
    this.persist();
    return this.getProgress();
  }
}
