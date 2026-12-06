/**
 * ASK XAVIOUR v3 — archive-level hybrid search (topic / acronym / sender) over the
 * WHOLE indexed mailbox (metadata: sender name, mailbox, domain, subject; held
 * bodies when we have them). Staged and bounded:
 *   Stage A  deterministic lexical — normalised whole-word matching, acronym
 *            forms (REN ↔ initials of "Regional Energy Networks"), simple
 *            singular/plural, word-order independent; scored per field.
 *   Stage B  only when A is weak: ONE Sonnet call producing ≤6 search variants
 *            (never an answer) — searched locally again.
 *   Stage C  rerank ≤20 candidates deterministically (score → recency), grouped
 *            by thread. No model sees the mailbox; at most the ≤20 candidate
 *            subjects/senders if adjudication is ever enabled (it is not here).
 * A weak result is reported as weak — the caller must NOT substitute context.
 */
import { RunBudget, estimateTokens, type RunLimits } from "../ai/budget";
import type { AdjudicationProvider } from "../ai/adjudicator";
import { ASK_LIMITS } from "./answer";
import type { IndexedMessage } from "../pipeline/indexer";
import { recordAI } from "../pipeline/ledger";

export interface SearchHit {
  m: IndexedMessage;
  score: number;
  /** Score from the user's OWN terms only — confidence is judged on this, never on expansion variants. */
  origScore: number;
  why: string[];
  /** Which of the user's terms this hit satisfied (exact/prefix/fuzzy, any field). */
  matched: string[];
}
export interface SearchResult {
  terms: string[];
  variantsTried: string[];
  /** Thread-grouped, best first, ≤20. */
  hits: SearchHit[];
  /** true when the best hit clears the confidence bar. */
  confident: boolean;
  scanned: number;
  bedrock: boolean;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  fields: string[];
}

const STOP = new Set("the a an and or of to in on for from with about at by as is are was were be been did does do have has had any anything all my me our we you your i it its this that these those there here what when where which who whom how why check find search look show me please tell give get can could would should email emails mail mails message messages thread conversation coming come came sent received regarding re fw fwd latest last recent recently ever was were there is any about news update updates info information again also just only really very like want need know see looking recall remember remembered something somewhere someone did make made got receive one ones time told said say says wrote write am im ok okay looking look another topic new different else now next moving separately unrelated back go earlier previous specifically actually".split(" "));
/** Small local topic vocabulary — "useful topic terms" a person's mail would use for the same thing. Searched as supporting variants (never a category system). */
export const TOPIC_SYNONYMS: Record<string, string[]> = {
  complain: ["complaint", "feedback", "issue", "grievance", "dissatisfied", "unhappy", "escalate", "escalation", "escalated", "dispute"], complaint: ["complain", "feedback", "issue", "grievance", "escalate", "escalation", "dispute"],
  refund: ["reimbursement", "money back", "chargeback", "credit"], invoice: ["bill", "receipt", "statement", "payment"], receipt: ["invoice", "payment", "order"],
  appointment: ["booking", "consultation", "visit", "schedule"], booking: ["reservation", "confirmation", "appointment"], reservation: ["booking", "confirmation", "table"],
  cancel: ["cancellation", "cancelled", "canceled"], interview: ["application", "recruit", "hiring", "role", "position"], flight: ["boarding", "itinerary", "airline", "ticket"],
  delivery: ["parcel", "shipment", "dispatched", "tracking", "courier"], insurance: ["policy", "claim", "cover", "premium"], rent: ["lease", "tenancy", "landlord", "deposit"],
  doctor: ["clinic", "hospital", "medical", "gp", "consultant"], hospital: ["clinic", "medical", "patient", "consultant", "appointment"], visa: ["immigration", "permit", "residence"], immigration: ["visa", "permit", "residence"],
  salary: ["payslip", "payroll", "pay"], contract: ["agreement", "terms", "offer", "signed"], password: ["reset", "login", "account", "verification"], code: ["verification", "otp", "passcode", "security"],
};
/** Levenshtein ≤ budget (1 for ≥6 letters, 2 for ≥9) — typos like "northgte", "complant". */
function editDistanceLE(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let cur = [i]; let rowMin = i;
    for (let j = 1; j <= b.length; j++) { const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)); cur.push(v); rowMin = Math.min(rowMin, v); }
    if (rowMin > max) return false;
    prev.splice(0, prev.length, ...cur);
  }
  return prev[b.length]! <= max;
}
/** How a term matches a normalised text: exact whole word > prefix (≥5 letters: "complain"→"complaint") > fuzzy (typo). */
export function matchTerm(text: string, term: string): "exact" | "prefix" | "fuzzy" | null {
  if (!text) return null;
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  const t = term.replace(/\./g, "");
  if (words.some((w) => w === t || w === `${t}s` || `${w}s` === t)) return "exact";
  if (t.length >= 5 && words.some((w) => w.startsWith(t) && w.length - t.length <= 6)) return "prefix";
  const budget = t.length >= 9 ? 2 : t.length >= 5 ? 1 : 0;
  if (budget && words.some((w) => w.length >= 5 && editDistanceLE(w, t, budget))) return "fuzzy";
  return null;
}
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9@.\s-]/g, " ").replace(/\s+/g, " ").trim();
const singular = (w: string) => (w.length > 4 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w);
/** Query → content terms (normalised, de-pluralised), keeping acronyms as typed. */
export function queryTerms(text: string): string[] {
  const raw = text.replace(/[?.!,;:"“”()]/g, " ").split(/[\s/|]+/).filter(Boolean);
  const out: string[] = [];
  for (const w of raw) {
    const n = norm(w.replace(/\.\.\.|…/g, "").replace(/\./g, ""));
    if (!n || n.length < 2 || STOP.has(n)) continue;
    out.push(singular(n));
  }
  return [...new Set(out)];
}
const initials = (name: string) => norm(name).split(/[\s-]+/).filter((w) => w.length >= 2 && !["of", "the", "and", "for"].includes(w)).map((w) => w[0]).join("");

/** Stage A over a given term set. Whole-word matches only (no "art" inside "party"). */
export function lexicalSearch(index: IndexedMessage[], terms: string[], opts: { fields?: ("sender" | "subject" | "body")[]; bodies?: Map<string, string>; now?: number; repliedThreads?: Set<string> } = {}): SearchHit[] {
  const fields = opts.fields ?? ["sender", "subject", "body"];
  const now = opts.now ?? Date.now();
  const want = terms.map((t) => t.replace(/\./g, "")).filter(Boolean);
  if (want.length === 0) return [];
  // Relationship signal: conversations I replied in are more likely "mine" ("a complaint I made").
  const repliedThreads = opts.repliedThreads ?? new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId));
  const grade = (k: "exact" | "prefix" | "fuzzy") => (k === "exact" ? 0 : k === "prefix" ? 1 : 2);
  const label = (k: "exact" | "prefix" | "fuzzy") => (k === "exact" ? "" : k === "prefix" ? "~" : "≈");
  const hits: SearchHit[] = [];
  for (const m of index) {
    if (m.sentByMe) continue;
    const why: string[] = [];
    const matched: string[] = [];
    let score = 0;
    const name = norm(m.fromName), local = norm(m.fromEmail.split("@")[0] ?? ""), domain = norm(m.fromEmail.split("@")[1] ?? ""), subj = norm(m.subject);
    const body = fields.includes("body") && opts.bodies?.get(m.id) ? norm(opts.bodies.get(m.id)!) : "";
    const acr = initials(m.fromName);
    for (const t of want) {
      let hit = false;
      if (fields.includes("sender")) {
        const kn = matchTerm(name, t);
        if (kn) { score += 6 - grade(kn); why.push(`sender name ${label(kn)}“${t}”`); hit = true; }
        else if (acr && acr === t) { score += 5; why.push(`acronym of “${m.fromName}”`); hit = true; }
        else { const kl = matchTerm(local, t); if (kl || local === t) { score += 5 - grade(kl ?? "exact"); why.push(`mailbox ${label(kl ?? "exact")}“${t}”`); hit = true; }
          else { const kd = domain.split(".").includes(t) ? "exact" : matchTerm(domain.replace(/\./g, " "), t); if (kd) { score += 4 - grade(kd); why.push(`domain ${label(kd)}“${t}”`); hit = true; } } }
      }
      if (fields.includes("subject")) { const ks = matchTerm(subj, t); if (ks) { score += 4 - grade(ks); why.push(`subject ${label(ks)}“${t}”`); hit = true; } }
      if (body) { const kb = matchTerm(body, t); if (kb) { score += 2 - Math.min(1, grade(kb)); why.push(`body ${label(kb)}“${t}”`); hit = true; } }
      if (hit) matched.push(t);
    }
    if (score === 0) continue;
    // All terms present somewhere → strong; you replied → more likely yours; recency breaks ties (≤1 pt over 90 days).
    // Coverage beats field weight: a message matching EVERY term outranks a sender that matches only some.
    if (matched.length === want.length && want.length > 1) { score += 8; why.push("all terms"); }
    if (repliedThreads.has(m.threadId)) { score += 1; why.push("you replied"); }
    const origScore = score;
    score += Math.max(0, 1 - (now - Date.parse(m.receivedAt)) / (90 * 864e5));
    hits.push({ m, score, origScore, why: [...new Set(why)], matched });
  }
  return hits.sort((a, b) => b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt));
}

/** Group by thread (best message per thread), cap 20. */
function groupThreads(hits: SearchHit[], cap = 20): SearchHit[] {
  const seen = new Set<string>(); const out: SearchHit[] = [];
  for (const h of hits) { if (seen.has(h.m.threadId)) continue; seen.add(h.m.threadId); out.push(h); if (out.length >= cap) break; }
  return out;
}

/** Confidence bar: a real field hit on a query term (≥4) — not just recency noise. */
const CONFIDENT = 4;

export const EXPAND_LIMITS: RunLimits = { ...ASK_LIMITS, maxOutputTokens: 120, maxCostUsdPerRun: 0.02, callTimeoutMs: 12_000 };
export const EXPAND_SYSTEM_PROMPT = `You expand ONE short mailbox search into up to 6 alternative search terms or phrases a person's email might use for the same thing (synonyms, full names of acronyms, organisation names, related words). Do not answer the question, do not add unrelated topics, do not invent people. Reply with a JSON array of strings only.`;

/**
 * Full staged search. `expand` is the optional Stage-B provider (Sonnet); it is
 * called at most once, only when Stage A is weak, and its output is just more
 * terms to search locally.
 */
export async function archiveSearch(index: IndexedMessage[], question: string, opts: { bodies?: Map<string, string>; expand?: AdjudicationProvider | null; fields?: ("sender" | "subject" | "body")[]; now?: number; record?: typeof recordAI; noTopicTerms?: boolean } = {}): Promise<SearchResult> {
  const terms = queryTerms(question);
  const fields = opts.fields ?? ["sender", "subject", "body"];
  const repliedThreads = new Set(index.filter((m) => m.sentByMe).map((m) => m.threadId));
  let hits = groupThreads(lexicalSearch(index, terms, { fields, bodies: opts.bodies, now: opts.now, repliedThreads }));
  const result: SearchResult = { terms, variantsTried: [...terms], hits, confident: (hits[0]?.origScore ?? 0) >= CONFIDENT, scanned: index.length, bedrock: false, fields };
  // Local topic vocabulary (no model): "complain" also looks for complaint/feedback/issue… as supporting evidence (×0.7).
  const topicTerms = [...new Set(terms.flatMap((t) => TOPIC_SYNONYMS[t] ?? []))].filter((t) => !terms.includes(t)).slice(0, 10);
  if (topicTerms.length && !opts.noTopicTerms) {
    const extra = lexicalSearch(index, topicTerms, { fields, bodies: opts.bodies, now: opts.now, repliedThreads }).map((h) => ({ ...h, score: h.score * 0.7, origScore: 0, matched: [], why: h.why.map((w) => `${w} (topic)`) }));
    const merged = new Map<string, SearchHit>();
    for (const h of [...lexicalSearch(index, terms, { fields, bodies: opts.bodies, now: opts.now, repliedThreads }), ...extra]) { const cur = merged.get(h.m.id); merged.set(h.m.id, cur ? { ...cur, score: cur.score + h.score, origScore: cur.origScore + h.origScore, why: [...cur.why, ...h.why], matched: [...new Set([...cur.matched, ...h.matched])] } : h); }
    hits = groupThreads([...merged.values()].sort((a, b) => b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt)));
    result.hits = hits; result.variantsTried = [...terms, ...topicTerms]; result.confident = (hits[0]?.origScore ?? 0) >= CONFIDENT;
  }
  if (result.confident || !opts.expand?.complete || terms.length === 0) return result;
  // Stage B — bounded expansion, then search the variants locally.
  const budget = new RunBudget(EXPAND_LIMITS, opts.expand.modelId, () => opts.now ?? Date.now());
  const user = JSON.stringify({ search: terms.join(" ") });
  try {
    budget.reserve(estimateTokens(user.length + EXPAND_SYSTEM_PROMPT.length));
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(new Error("call timeout")), EXPAND_LIMITS.callTimeoutMs);
    let res;
    try { res = await opts.expand.complete(EXPAND_SYSTEM_PROMPT, user, { signal: ctl.signal, maxOutputTokens: EXPAND_LIMITS.maxOutputTokens }); } finally { clearTimeout(timer); }
    budget.settle(res.usage);
    result.bedrock = true; result.usage = { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: budget.snapshot().costUsd };
    const a = res.text.indexOf("["), b = res.text.lastIndexOf("]");
    const variants = a >= 0 && b > a ? (JSON.parse(res.text.slice(a, b + 1)) as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 6) : [];
    // Generic corporate / contact words would match half the mailbox — never search them as variants.
    const GENERIC = new Set(["inc", "ltd", "llc", "plc", "limited", "company", "co", "corp", "corporation", "group", "holding", "holdings", "solution", "solutions", "technologie", "technology", "technologies", "service", "services", "support", "team", "office", "customer", "client", "account", "international", "global", "ireland", "irish", "dublin", "uk", "europe", "online", "digital", "systems", "system", "partners", "enterprise"]);
    const extraTerms = [...new Set(variants.flatMap((v) => queryTerms(v)))].filter((t) => !terms.includes(t) && !GENERIC.has(t) && t.length >= 3).slice(0, 12);
    result.variantsTried = [...terms, ...extraTerms];
    (opts.record ?? recordAI)("ask", "ask_search_expand", { runId: `ask-x-${Date.now().toString(36)}`, modelId: opts.expand.modelId, at: new Date().toISOString(), outcome: "ok", calls: 1, latencyMs: 0, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, estCostUsd: result.usage.costUsd, deterministic: "uncertain", note: `variants: ${variants.join(" | ")}` });
    if (extraTerms.length) {
      // Original terms keep their weight; variants are supporting evidence only (×0.7) so a synonym never outranks the literal ask.
      const expanded = lexicalSearch(index, extraTerms, { fields, bodies: opts.bodies, now: opts.now, repliedThreads }).map((h) => ({ ...h, score: h.score * 0.7, origScore: 0, matched: [], why: h.why.map((w) => `${w} (variant)`) }));
      const merged = new Map<string, SearchHit>();
      for (const h of [...lexicalSearch(index, terms, { fields, bodies: opts.bodies, now: opts.now }), ...expanded]) { const cur = merged.get(h.m.id); merged.set(h.m.id, cur ? { ...cur, score: cur.score + h.score, origScore: cur.origScore + h.origScore, why: [...cur.why, ...h.why] } : h); }
      // Variants re-rank and may surface candidates, but a result is confident ONLY if the user's own terms hit the top candidate.
      hits = groupThreads([...merged.values()].sort((a, b) => b.origScore - a.origScore || b.score - a.score || b.m.receivedAt.localeCompare(a.m.receivedAt)));
      result.hits = hits; result.confident = (hits[0]?.origScore ?? 0) >= CONFIDENT;
    }
  } catch {
    // Expansion is optional; a failure leaves the deterministic result untouched.
  } finally { budget.close(); }
  return result;
}
