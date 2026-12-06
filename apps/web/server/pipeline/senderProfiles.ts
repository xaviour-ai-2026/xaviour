/**
 * Sender profiles — a lightweight per-user cache describing who a sender is,
 * built ONLY from what we already hold: the metadata index (volume, bulk
 * ratios, no-reply ratios, Gmail categories), the user's Sent/reply
 * history, and confirmed decision-memory rules. No external enrichment; when
 * identity stays unclear the profile says `unknown` and the AI may fill it
 * later (shadow mode). Phase 2: persistence flows through an injected
 * DomainStore (StateStore.senderProfiles, per user + Google account); the
 * index and decision memory are the injected per-user handles, never globals.
 */
import type { DomainStore, SenderProfilesFile } from "../state/stateStore";
import type { MailIndex } from "./indexer";
import type { PreferenceStore } from "./preferences";
import { classifySector, SHARED_RELAY, type Sector, type SenderType } from "./semantics";

export interface SenderProfile {
  key: string; // sender mailbox (lowercase) or bare domain
  kind: "sender" | "domain";
  senderType: SenderType;
  sector: Sector;
  received: number;
  /** Threads with this sender that the user has written into. */
  repliedThreads: number;
  bulkRatio: number; // share carrying List-Unsubscribe or CATEGORY_PROMOTIONS
  noReplyRatio: number;
  /** Confirmed rule verdicts that mention this sender/domain (decision memory). */
  confirmed: string[];
  source: "index+sent+prefs";
  builtAt: string;
}

const MAX_AGE_MS = 60 * 60_000; // rebuild at most hourly, or when the index moved

const FREEMAIL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|proton(mail)?|gmx)\./i;
const AUTOMATED = /^(no-?reply|noreply|donotreply|do-not-reply|notifications?|alerts?|mailer|automated|bounce|system|invoice|receipts?|billing|statements?)/i;

/**
 * Derive senderType from aggregate ratios + sector; `unknown` when nothing is
 * decisive. Exported so other callers (the mobile Moment builder) classify a
 * sender with THIS logic rather than growing a second set of heuristics.
 */
export function typeFor(key: string, sector: Sector, protectedSector: boolean, n: number, bulk: number, noReply: number, replied: number, humanName: boolean): SenderType {
  const domain = key.includes("@") ? key.split("@")[1] ?? "" : key;
  const local = key.includes("@") ? key.split("@")[0] ?? "" : "";
  if (protectedSector) return "institution";
  if (n >= 2 && bulk >= 0.5) return "bulk";
  if ((n >= 2 && noReply >= 0.5) || AUTOMATED.test(local)) return "service";
  if (FREEMAIL.test(domain) || (replied > 0 && humanName)) return "person";
  if (n >= 3 && bulk >= 0.3) return "bulk";
  if (sector !== "unknown" && n >= 2) return "institution";
  return "unknown";
}

/**
 * Per-user profile cache over the injected store. env.ts loads the persisted
 * file once and constructs this with the sibling index / preference handles.
 */
export class SenderProfileCache {
  private cached: SenderProfilesFile | null;
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<SenderProfilesFile>;
  private index: MailIndex;
  private prefs: PreferenceStore;

  constructor(store: DomainStore<SenderProfilesFile>, loaded: SenderProfilesFile | null, index: MailIndex, prefs: PreferenceStore) {
    this.store = store;
    this.index = index;
    this.prefs = prefs;
    this.cached = loaded;
  }

  private persist(): void {
    const snapshot = this.cached;
    if (!snapshot) return;
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("sender-profiles save failed:", err));
  }
  flush(): Promise<void> { return this.q; }

  /** (Re)build all profiles from the index + Sent history + rules. Cheap (single pass). */
  rebuildProfiles(): SenderProfilesFile {
    const index = this.index.getIndexedMessages();
    const myThreads = new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId));
    type Acc = { n: number; bulk: number; noReply: number; replied: number; humanName: boolean; sampleName: string; sampleSubject: string };
    const acc = new Map<string, Acc>();
    const bump = (key: string, m: (typeof index)[number]) => {
      const a = acc.get(key) ?? { n: 0, bulk: 0, noReply: 0, replied: 0, humanName: false, sampleName: m.fromName, sampleSubject: m.subject };
      a.n++;
      if (m.hasListUnsubscribe || (m.labelIds ?? []).includes("CATEGORY_PROMOTIONS")) a.bulk++;
      if (m.isFromNoReply) a.noReply++;
      if (myThreads.has(m.threadId)) a.replied++;
      if (/^\S+\s+\S+/.test(m.fromName) && !/team|support|hello|info|news|noreply|no-reply/i.test(m.fromName)) a.humanName = true;
      acc.set(key, a);
    };
    for (const m of index) {
      if (m.sentByMe) continue;
      const email = m.fromEmail.toLowerCase();
      bump(email, m);
      bump(email.split("@")[1] ?? "", m);
    }
    const confirmed = new Map<string, string[]>();
    for (const r of this.prefs.listRules()) confirmed.set(r.target.value.toLowerCase(), [...(confirmed.get(r.target.value.toLowerCase()) ?? []), `${r.verdict}${r.when ? ` [${r.when.familyLabel}]` : ""}`]);

    const builtAt = new Date().toISOString();
    const profiles: Record<string, SenderProfile> = {};
    for (const [key, a] of acc) {
      const kind = key.includes("@") ? "sender" : "domain";
      const sec = classifySector(kind === "sender" ? key : `x@${key}`, a.sampleName, "");
      profiles[key] = {
        key, kind,
        sector: sec.sector,
        senderType: typeFor(key, sec.sector, sec.protected, a.n, a.bulk / a.n, a.noReply / a.n, a.replied, a.humanName),
        received: a.n, repliedThreads: a.replied,
        bulkRatio: Number((a.bulk / a.n).toFixed(2)), noReplyRatio: Number((a.noReply / a.n).toFixed(2)),
        confirmed: confirmed.get(key) ?? [],
        source: "index+sent+prefs", builtAt,
      };
    }
    const s: SenderProfilesFile = { historyId: this.index.getProgress().historyId ?? "", builtAt, profiles };
    this.cached = s;
    this.persist();
    return s;
  }

  /** Profile for a sender mailbox, falling back to its domain. Rebuilds when stale. */
  profileFor(email: string): SenderProfile | undefined {
    let s = this.cached;
    const stale = !s || Date.now() - Date.parse(s.builtAt) > MAX_AGE_MS || s.historyId !== (this.index.getProgress().historyId ?? "");
    if (stale) { try { s = this.rebuildProfiles(); } catch { /* index not ready — fall back to whatever we have */ } }
    if (!s) return undefined;
    const e = email.toLowerCase();
    const domain = e.split("@")[1] ?? "";
    // Shared relay domains (Stripe receipts, Google Groups…) say nothing about THIS sender — sender-level only.
    return s.profiles[e] ?? (SHARED_RELAY.test(domain) ? undefined : s.profiles[domain]);
  }

  listProfiles(): SenderProfile[] {
    return Object.values(this.cached?.profiles ?? {});
  }
}
