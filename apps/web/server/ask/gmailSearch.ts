/**
 * ASK XAVIOUR — Gmail-native mailbox retrieval (2026-08-19).
 * Gmail already does full-text search over every message better than a local
 * metadata index can; so for "do you remember a complaint about Northgate?":
 *   question → 1–4 Gmail `q` strings (strict AND, topic-OR variants, from:me
 *   for things "I did", loose OR) → Gmail messages.list per query (read-only,
 *   ≤15 ids each) → dedupe by thread → ONE metadata batch (≤40) → local ranking
 *   (which queries hit, subject/sender coverage, recency) → SearchResult that the
 *   existing answerTopic turns into direct / candidates / clarification.
 * The local index stays the source for Today/Waiting/People/structured state and
 * is the fallback when Gmail is unreachable. No embeddings, no graph, no model
 * in the retrieval step (Sonnet only interprets already-returned results).
 */
import { fetchMetadataBatch, listMessageIds } from "../google/gmail";
import type { GoogleAccountContext } from "../google/accountContext";
import type { IndexedMessage } from "../pipeline/indexer";
import { classifyMetadata } from "../pipeline/indexer";
import { TOPIC_SYNONYMS, archiveSearch, matchTerm, queryTerms, type SearchHit, type SearchResult } from "./search";

export const GMAIL_SEARCH_LIMITS = { queries: 4, idsPerQuery: 15, metadataFetch: 40 } as const;

/** "I did / I sent / my complaint" → the user authored part of it: add a from:me variant. */
const MINE_RE = /\b(i (did|made|sent|wrote|raised|filed|submitted|lodged)|my (complaint|email|message|request|application|query|claim)|from me|i complained|i asked)\b/i;

export type GmailQueryKind = "anchors" | "primary" | "object" | "widened" | "mine" | "loose";

/** Modality / hedging / filler — never search terms. */
const MODAL = new Set("maybe might may possibly probably perhaps likely seem seems seemed think thought guess suppose whether kind sort thing things stuff relation related relating regard concerning around roughly some sometime somewhere already still yet ever even quite rather pretty really actually basically literally apparently hopefully please anything everything nothing something".split(" "));
/** Status / outcome words — useful for ranking, too vague to anchor a search. */
const STATUS = new Set("completed complete done finished pending approved rejected accepted received sent submitted processed resolved closed open outstanding confirmed cancelled canceled successful failed paid unpaid due overdue late delayed ready".split(" "));
/** Generic objects — real words but shared by thousands of mails; second-tier anchors only (grant > application). */
const GENERIC_OBJECT = new Set("application request email message query issue form document letter detail details information account service status update confirmation response reply answer notice notification reminder invoice receipt order payment booking appointment ticket case file report summary statement question".split(" "));
/** Organisation suffix words — part of a name, but the distinctive word is the other one ("Northgate" in "Northgate Hospital"). */
const ORG_SUFFIX = new Set("hospital clinic bank hotel ltd limited group centre center university college services service insurance healthcare council rail airlines airways stores store company inc plc".split(" "));
/** Places / adjectives of origin — clues, not anchors. */
const PLACE = new Set("ireland irish dublin cork galway uk britain british european europe eu spain spanish france french german germany italy italian usa american online".split(" "));

export interface Distilled {
  /** 1–3 strong anchors, most specific first (entity / topic). */
  anchors: string[];
  /** Generic object word to try WITH the primary anchor ("grant application"). */
  object?: string;
  /** Weaker clues — used for ranking only (REN, energy, acknowledgement, completed, ireland). */
  clues: string[];
}

/**
 * Distil a natural-language ask into what Gmail should actually search for: high-information
 * concepts (entity/org, topic, object, status, time), not every word of the sentence.
 */
export function distillQuery(question: string, terms = queryTerms(question)): Distilled {
  const capitalised = new Set([...question.matchAll(/(?:^|[\s(])([A-Z][A-Za-z0-9&'’-]{1,})/g)].map((m) => m[1]!.toLowerCase().replace(/\.$/, "")).filter((w, i, arr) => !(i === 0 && /^(what|when|where|who|did|do|does|is|are|was|were|can|could|would|should|show|find|any|tell|how|have|has|the|my|ok|okay)$/.test(w)) || arr.indexOf(w) !== i));
  const lowerQ = question.toLowerCase();
  const scored = terms.map((t) => {
    const isModal = MODAL.has(t), isStatus = STATUS.has(t), isPlace = PLACE.has(t), isGeneric = GENERIC_OBJECT.has(t);
    const entity = capitalised.has(t) && !isPlace && !isGeneric;
    const acronym = /^[a-z]{2,5}$/.test(t) && new RegExp(`\\b${t.toUpperCase()}\\b`).test(question);
    const objectOfPrep = new RegExp(`\\b(for|about|regarding|re|on|of|to)\\s+(the\\s+|my\\s+|a\\s+|an\\s+)?${t}`).test(lowerQ);
    const firstOfName = entity && new RegExp(`\\b${t}\\s+[A-Z]`, "i").test(question) && !new RegExp(`[A-Z][a-z]+\\s+${t}\\b`, "i").test(question);
    let score = Math.min(t.length, 12);
    if (entity) score += 8; if (acronym) score += 4; if (objectOfPrep) score += 4; if (firstOfName) score += 3;
    if (ORG_SUFFIX.has(t)) score -= 5;
    if (isGeneric) score -= 9; if (isPlace) score -= 7; if (isStatus) score -= 20; if (isModal) score -= 30;
    return { t, score, isGeneric, isStatus, isModal, isPlace, entity, acronym };
  });
  const usable = scored.filter((x) => !x.isModal);
  const anchorsRanked = usable.filter((x) => !x.isStatus && !x.isPlace && !x.isGeneric).sort((a, b) => b.score - a.score);
  const anchors = anchorsRanked.slice(0, 3).map((x) => x.t);
  const object = usable.find((x) => x.isGeneric)?.t;
  // Nothing specific at all ("any application?") → the object becomes the anchor.
  if (anchors.length === 0 && object) anchors.push(object);
  const clues = usable.map((x) => x.t).filter((t) => !anchors.includes(t));
  return { anchors, object: object && !anchors.includes(object) ? object : undefined, clues };
}

/** Gmail `q` strings for a question, most specific first: anchors AND → primary alone → primary + object → widened / from:me / loose. */
export function buildGmailQueries(question: string, terms = queryTerms(question)): { q: string; kind: GmailQueryKind }[] {
  const d = distillQuery(question, terms);
  if (d.anchors.length === 0) return [];
  const out: { q: string; kind: GmailQueryKind }[] = [];
  const primary = d.anchors[0]!;
  if (d.anchors.length >= 2) out.push({ q: d.anchors.join(" "), kind: "anchors" });
  out.push({ q: primary, kind: "primary" });
  if (d.object) out.push({ q: `${primary} ${d.object}`, kind: "object" });
  // Topic-widened: anchors whose vocabulary exists become OR groups — northgate (complaint OR complain OR escalation …).
  const widened = d.anchors.map((t) => { const syn = (TOPIC_SYNONYMS[t] ?? []).filter((x) => !/\s/.test(x)).slice(0, 4); return syn.length ? `(${[t, ...syn].join(" OR ")})` : t; });
  if (widened.some((w) => w.startsWith("("))) out.push({ q: widened.join(" "), kind: "widened" });
  // Things the user did themselves.
  if (MINE_RE.test(question)) out.push({ q: `from:me ${primary}`, kind: "mine" });
  // Loose OR over anchors + clues — last resort for candidates / clarification.
  const loose = [...d.anchors, ...d.clues].slice(0, 4);
  if (loose.length >= 2) out.push({ q: `(${loose.join(" OR ")})`, kind: "loose" });
  const seen = new Set<string>();
  return out.filter((x) => (seen.has(x.q) ? false : (seen.add(x.q), true))).slice(0, GMAIL_SEARCH_LIMITS.queries);
}

export interface GmailSearchResult extends SearchResult {
  /** Which `q` strings ran and how many ids each returned — for the report. */
  queries: { q: string; ids: number }[];
  engine: "gmail" | "local";
}

/**
 * Run the queries against Gmail (read-only), rank locally, and shape the result like the local
 * archive search so answerTopic / refinement / See-all keep working unchanged.
 * Falls back to the local index search when Gmail is unavailable.
 */
export async function gmailSearch(index: IndexedMessage[], question: string, opts: { ctx: GoogleAccountContext; myEmail: string; now?: number; bodies?: Map<string, string> }): Promise<GmailSearchResult> {
  const now = opts.now ?? Date.now();
  const allTerms = queryTerms(question);
  const d = distillQuery(question, allTerms); // the result's "terms" are the anchors — coverage/clarification talk about anchors, never filler
  const queries = buildGmailQueries(question, allTerms);
  const ran: { q: string; ids: number }[] = [];
  const byId = new Map<string, { kinds: Set<GmailQueryKind>; rank: number }>();
  try {
    for (const { q, kind } of queries) {
      // Loose OR is a last resort: skip once the specific queries already gave enough distinct results.
      if (kind === "loose" && byId.size >= 8) { ran.push({ q, ids: -1 }); continue; }
      const { ids } = await listMessageIds(opts.ctx, q, GMAIL_SEARCH_LIMITS.idsPerQuery);
      ran.push({ q, ids: ids.length });
      ids.forEach((id, i) => { const cur = byId.get(id) ?? { kinds: new Set<GmailQueryKind>(), rank: 99 }; cur.kinds.add(kind); cur.rank = Math.min(cur.rank, i); byId.set(id, cur); });
    }
  } catch {
    // Gmail unreachable → local index search over the SAME distilled anchors (never the whole sentence), flagged as such.
    const local = await archiveSearch(index, d.anchors.join(" ") || question, { bodies: opts.bodies, expand: null, now });
    return { ...local, queries: [...ran, { q: `(local index, Gmail unavailable): ${d.anchors.join(" ")}`, ids: local.hits.length }], engine: "local" };
  }
  // If the strict anchors-AND query found nothing but the primary did, the extra anchors were over-specification:
  // demote them to ranking clues so the primary's results are presented directly (grant → "Re: Grant Application"), not as a miss.
  const anchorsRan = ran.find((x) => x.q === d.anchors.join(" ") && d.anchors.length >= 2);
  const primaryHits = [...byId.values()].some((v) => v.kinds.has("primary") || v.kinds.has("object"));
  if (anchorsRan && anchorsRan.ids === 0 && primaryHits) { const demoted = d.anchors.slice(1); d.clues = [...demoted, ...d.clues]; d.anchors = [d.anchors[0]!]; }
  const terms = d.anchors;
  const ids = [...byId.keys()].slice(0, GMAIL_SEARCH_LIMITS.metadataFetch);
  const known = new Map(index.map((m) => [m.id, m]));
  const missing = ids.filter((id) => !known.has(id));
  const fetched = missing.length ? await fetchMetadataBatch(opts.ctx, missing, opts.myEmail).catch(() => []) : [];
  const metas: IndexedMessage[] = ids.map((id) => known.get(id) ?? (() => { const f = fetched.find((x) => x.id === id); return f ? { ...f, category: classifyMetadata(f) } : undefined; })()).filter((x): x is IndexedMessage => !!x);
  const repliedThreads = new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId));
  // Rank what Gmail returned: which query found it (anchors > object > primary > widened > mine > loose), anchor/clue coverage in subject/sender, your conversation, Gmail order, recency.
  const hits: SearchHit[] = metas.map((m) => {
    const via = byId.get(m.id)!;
    const hay = `${m.fromName} ${m.fromEmail.replace(/[@.]/g, " ")} ${m.subject}`.toLowerCase();
    const senderHay = `${m.fromName} ${m.fromEmail}`.toLowerCase();
    const matchedAnchors = terms.filter((t) => matchTerm(hay, t));
    const matchedClues = d.clues.filter((t) => matchTerm(hay, t));
    const why: string[] = [];
    let score = 0;
    if (via.kinds.has("anchors")) { score += 12; why.push(`matches ${terms.join(" + ")} (Gmail)`); }
    else if (via.kinds.has("object")) { score += 10; why.push(`matches ${terms[0]} ${d.object} (Gmail)`); }
    else if (via.kinds.has("primary")) { score += 7; why.push(`matches “${terms[0]}” (Gmail)`); }
    else if (via.kinds.has("widened")) { score += 5; why.push("matches with related words"); }
    if (via.kinds.has("mine")) { score += 4; why.push("you wrote it"); }
    if (via.kinds.size === 1 && via.kinds.has("loose")) { score += 2; why.push("matches some words"); }
    for (const t of matchedAnchors) why.push(`“${t}” in ${matchTerm(senderHay, t) ? "sender" : "subject"}`);
    for (const t of matchedClues) why.push(`clue “${t}”`);
    score += matchedAnchors.length * 2 + matchedClues.length * 1.5;
    if (repliedThreads.has(m.threadId) || m.sentByMe) { score += 1; why.push("your conversation"); }
    score += Math.max(0, 2 - via.rank / 7);
    const gmailConfident = via.kinds.has("anchors") || via.kinds.has("object") || via.kinds.has("primary");
    const origScore = gmailConfident || matchedAnchors.length === terms.length ? Math.max(score, 4) : matchedAnchors.length ? Math.min(score, 3.9) : 0;
    score += Math.max(0, 1 - (now - Date.parse(m.receivedAt)) / (180 * 864e5));
    return { m, score, origScore, why, matched: via.kinds.has("anchors") ? terms : matchedAnchors.length ? matchedAnchors : via.kinds.has("primary") || via.kinds.has("object") ? [terms[0]!] : [] };
  });
  const seen = new Set<string>(); const grouped: SearchHit[] = [];
  for (const h of hits.sort((a, b) => b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt))) { if (seen.has(h.m.threadId)) continue; seen.add(h.m.threadId); grouped.push(h); if (grouped.length >= 20) break; }
  const confident = grouped.some((h) => h.origScore >= 4);
  // Gmail has no typo tolerance ("Savils" → 0). When Gmail finds nothing confident, the local fuzzy index search gets a say; it wins only if IT is confident.
  if (!confident) {
    const local = await archiveSearch(index, terms.join(" ") || question, { bodies: opts.bodies, expand: null, now });
    if (local.confident) return { ...local, queries: [...ran, { q: "(local fuzzy index)", ids: local.hits.length }], engine: "local" };
  }
  return { terms, variantsTried: queries.map((x) => x.q), hits: grouped, confident, scanned: index.length, bedrock: false, fields: ["gmail full text", "sender", "subject"], queries: ran, engine: "gmail" };
}
