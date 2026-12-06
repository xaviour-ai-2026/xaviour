/**
 * ASK XAVIOUR — routing + entity resolution. Deterministic, no model.
 *
 * A question is turned into (intent, target) before anything is retrieved:
 *   intent  — a SMALL fixed set (find / state / waiting / owed / history /
 *             last_contact / missed / draft / revise / action / unknown)
 *   target  — who the question is about: a person (email) or an organisation
 *             (domain / display name), resolved against what Xaviour already
 *             knows (People cards, Waiting counterparts, Today cards, the
 *             metadata index's senders). Short follow-ups ("draft a reply",
 *             "make it shorter") carry no target and inherit the session's.
 * Nothing here reads bodies or calls Bedrock.
 */
import type { Decision, Person, WaitingItem } from "@xaviour/core/schemas";
import type { IndexedMessage } from "../pipeline/indexer";
import { ES_STOP, REFERS_BACK_ES, classifyIntentEs, foldSpanish } from "./resolveEs";
import { detectLanguage } from "../i18n/detect";

export type AskIntent =
  | "find" | "state" | "waiting" | "owed_by_me" | "unanswered" | "history" | "last_contact" | "missed"
  | "draft" | "revise" | "action" | "schedule" | "recall" | "detail" | "more" | "review" | "topic" | "unknown";

/** v3 retrieval planner — which Xaviour knowledge source a question needs. Decided BEFORE entity resolution. */
export type AskSource = "xaviour_state" | "person_or_org" | "thread_or_message" | "topic_or_archive" | "current_object_followup" | "draft_or_action";
export function planSource(intent: AskIntent, text: string, hasFocus: boolean): AskSource {
  if (intent === "draft" || intent === "revise" || intent === "action" || intent === "schedule") return "draft_or_action";
  if (intent === "more" || intent === "detail") return "current_object_followup";
  if (intent === "waiting" || intent === "unanswered" || intent === "missed" || intent === "review") return "xaviour_state";
  if (intent === "recall" || intent === "topic" || intent === "find") return "topic_or_archive";
  // Pronoun-only state questions ("did it resolve?", "when was that?") follow the current object.
  if (hasFocus && /\b(it|that|this|they|them|he|she)\b/i.test(text) && !/\b[A-Z][a-z]{2,}/.test(text.replace(/^\w+/, ""))) return "current_object_followup";
  if (intent === "last_contact" || intent === "history" || intent === "state" || intent === "owed_by_me") return "person_or_org";
  return "topic_or_archive";
}

/** Who a question is about. `emails` are the concrete mailboxes; `domain` widens to the organisation. */
export interface AskTarget {
  label: string;
  emails: string[];
  domain?: string;
  personId?: string;
  /** How the target was matched — for the report. */
  matchedBy: "mention" | "person" | "company" | "sender" | "domain" | "session";
}

export interface RouteResult {
  intent: AskIntent;
  /** A capitalised name was asked about but matched nobody — answer "I don't know X" instead of guessing. */
  unresolvedName?: string;
  target?: AskTarget;
  /** Candidates when the name matched more than one distinct mailbox/organisation. */
  ambiguous?: AskTarget[];
  /** Free-text revision instruction (revise) or action verb (action). */
  instruction?: string;
  /** Explicit override: "draft anyway", "even so", "regardless". */
  force: boolean;
}

/* ───────────────────────── intent ───────────────────────── */

const RE = {
  revise: /^(make (it|that|this)|shorter|longer|warmer|friendlier|firmer|more (formal|casual|direct|polite)|less (formal|wordy)|tone|rewrite|reword|rephrase|tighten|soften|polish|add |remove |drop |mention |change |tweak|say |start with|end with|sign off)/i,
  draft: /\b(draft|write|compose|prepare|put together)\b.*\b(reply|response|answer|follow[- ]?up|email|message|note|nudge)\b|\b(reply|respond|answer|get back) to\b|\bdraft a\b|\bwrite (back|to)\b/i,
  // Phase 3A: a request to put a meeting in the calendar. "reschedule"/"cancel" are deliberately NOT here (not executable yet).
  schedule: /\b(schedule|book|set up|arrange|organi[sz]e|put\b.{0,60}\bin (my |the )?calendar|add\b.{0,60}\bto (my |the )?calendar|calendar invite|create (a |an )?(meeting|event|call|invite)|(a |an )?(meeting|call|catch[- ]?up|sync|coffee|lunch) with\b)/i,
  action: /\b(ignore|mute|stop showing|never show|clear|dismiss|resolve|close|mark (it|this|that|the)?|snooze|remind me|archive|file|tidy|keep waiting|nudge)\b/i,
  waiting: /\b(waiting (on|for)|owed? (to )?me|heard back|haven'?t (heard|got back|received|gotten)|hasn'?t (replied|responded|got back|come back|answered)|no (reply|response|word) from|still (open|pending|outstanding)|chasing|owe me)\b/i,
  unanswered: /\b(haven'?t (i )?(replied|responded|answered|got back)|who (haven'?t|have i not) (i )?(replied|responded|answered)|need(s)? (a |my )?(reply|response|answer)|owe (a )?(reply|response|answer)|unanswered|not replied|who'?s waiting on me|reply to)\b/i,
  owed: /\b(did i (promise|commit|say|offer|agree)|promise[sd]?|commit(ted|ment)?|owe (them|him|her|[A-Z][a-z]+)|said i(’|')?d|i (said|told) (i|them)|what do i owe)\b/i,
  history: /\b(summari[sz]e|history|relationship|overview|background|recap|catch me up on|everything (with|about|from)|how (do|are) things with|who is|who'?s)\b/i,
  last_contact: /\b(when did|when was the (last|latest|most recent)|last (time|message|email|mail|contact|heard|spoke|wrote|reply|replied|one)|latest one|most recent(ly| one)?|how long (since|ago))\b/i,
  missed: /\b(missed|while i was (away|out|off|travelling|on holiday)|catch( me)? up|important|urgent|attention|what (do|should) i (need|have) to|what'?s (new|pending|open|on my plate|outstanding)|anything (new|pending|open|i should)|today|priorit)/i,
  find: /\b(find|search|look (for|up)|show me|where'?s|where is|pull up|locate|the (email|mail|message|thread|one) (from|about|where))\b/i,
  state: /\b(what happened|what'?s (happening|going on|the (status|story|latest|situation|deal)|up)|where (are we|do (we|things) stand|does (it|this|that) stand)|status|update on|latest on|did .+\b(resolve|go through|take|get|actually|work|happen|arrive|come|confirm|fix|sort|pay|refund)|is .+\b(resolved|sorted|done|paid|fixed|settled|closed|still|confirmed|booked)|has .+\b(been|arrived|resolved|replied|confirmed)|any news|how did .+ go|whatever happened)\b/i,
  force: /\b(anyway|regardless|even so|still want|i know|override|go ahead|write one anyway)\b/i,
  review: /\b(pending (emails?|mails?|messages?|items?|things?|decisions?)|(emails?|mails?|items?|things?) (to|for) (me to )?(review|decide|look at|deal with|handle)|what (do|should|must) i (need to )?(review|decide|look at|handle|deal with)|what(’|')?s (pending|waiting for (me|my decision)|in review|on my plate|for review)|needs? (my|a) (decision|review|attention)|waiting for my (decision|review|call)|what'?s left|to[- ]do|todo|outstanding (decisions|items|things))\b/i,
  topic: /\b(do you know (about|of|anything about)|know anything about|(heard|seen) anything (about|from|of)|what about\b|(the |any |some |my |those |these )?[A-Za-z0-9&'’-]+ (emails?|mails?|messages?)\??$|(emails?|mails?|messages?) (from|about|by) [A-Za-z0-9]|show me (the |my |any )?(response|reply|answer|email|mail|message|thread)|(any|some|an|the|every|all|which|what) (emails?|mails?|messages?|threads?|conversations?|correspondence|mentions?)( (about|on|regarding|re|mentioning|from|for|with|related to|to do with))|(check|search|look (through|in|at)|go through|scan|find) (my |the |through my )?(emails?|mails?|inbox|messages?|archive|history)|(emails?|mails?|messages?) (about|regarding|mentioning|related to|on the subject of)|is there (any|an|some)( email| mail| message| thread)?( about| on| from| regarding)|anything (about|on|regarding|from|mentioning)|(did|have) i (ever )?(get|got|receive|received) (any|an|something|anything)( email| mail| message)?( about| from| regarding)|what do i have (from|about|on))(?:\b|$)/i,
  recall: /\b(do you remember|remember (that|the|my)|that (reservation|booking|flight|hotel|dinner|order|email|mail|message|invoice|receipt) (from|about|i)|the (reservation|booking|flight|hotel|dinner|order) (from|i|we|last)|what was (that|the) (reservation|booking|flight|order)|find (my|the|that) (reservation|booking|flight|order|receipt|invoice|confirmation))\b/i,
  more: /^(tell me more( about (it|that|this|them))?|more( details| about (it|that|this))?|go on|what else|details|expand|elaborate)[.?!]?$/i,
  detail: /^(was|were|is|are|did|does|do|has|have|any|anything)\b.*\b(mention|mentioned|say|said|include|included|there|about|cost|price|time|date|address|parking|deposit|cancell|refund|attach|number|reference|confirm)/i,
};

/** Pronoun-only references that point at the session's current target/draft. */
const REFERS_BACK = /\b(it|that|this|them|him|her|she|he|they|the (draft|reply|thread|conversation|same|booking|reservation))\b/i;

export function classifyIntent(text: string, hasDraft: boolean): { intent: AskIntent; instruction?: string } {
  const t = text.trim();
  // A Spanish question uses the Spanish table only (English patterns such as "important" would
  // otherwise match "importante"); anything else tries English first, then Spanish (resolveEs.ts).
  if (detectLanguage(t).language === "es") return classifyIntentEs(t, hasDraft);
  // A short instruction while a draft is live is a revision ("shorter and warmer", "make it less formal").
  // Without a live draft the same phrasing still routes to "revise" (answered deterministically: "no draft yet") — never to a model call.
  if (t.split(/\s+/).length <= 12 && (RE.revise.test(t) || (hasDraft && /\b(shorter|longer|warmer|formal|casual|friendl|firm|concise|brief|detail)/i.test(t))) && !RE.draft.test(t)) return { intent: "revise", instruction: t };
  if (RE.more.test(t)) return { intent: "more" };
  if (RE.review.test(t)) return { intent: "review" };
  if (RE.recall.test(t)) return { intent: "recall" };
  if (RE.schedule.test(t) && !/\b(reschedul\w*|cancel\w*|move|postpone\w*|when (is|was)|did|what time)\b/i.test(t)) return { intent: "schedule" };
  if (RE.topic.test(t) && !RE.draft.test(t)) return { intent: "topic" };
  // "did they ever write to me?" is a history question, not a request to write.
  if (RE.draft.test(t) && !/^(did|has|have|does|do|was|were|is|are|when|who)\b/i.test(t)) return { intent: "draft" };
  if (RE.owed.test(t)) return { intent: "owed_by_me" };
  if (RE.unanswered.test(t) && !/\b(from|by)\s+[A-Z]/.test(t)) return { intent: "unanswered" };
  if (RE.waiting.test(t)) return { intent: "waiting" };
  // "when did I apply…" / "did I ever send…" is about MY mail history → search, not a person's last message.
  if (RE.last_contact.test(t) && /\b(did i|have i|i (applied|apply|sent|submitted|filed|registered|booked|paid|wrote)|my (application|request|booking|order|claim|payment))\b/i.test(t)) return { intent: "topic" };
  if (RE.last_contact.test(t)) return { intent: "last_contact" };
  if (RE.history.test(t)) return { intent: "history" };
  if (RE.action.test(t) && !RE.state.test(t)) return { intent: "action", instruction: t };
  if (RE.state.test(t)) return { intent: "state" };
  // Short yes/no about a detail ("Was parking mentioned?") — only meaningful with something in focus; the orchestrator checks.
  if (RE.detail.test(t) && t.split(/\s+/).length <= 10) return { intent: "detail" };
  if (RE.missed.test(t)) return { intent: "missed" };
  if (RE.find.test(t)) return { intent: "find" };
  return classifyIntentEs(t, hasDraft);
}

/* ───────────────────────── entities ───────────────────────── */

/** One known correspondent, built from what the index + snapshot already hold. */
export interface DirectoryEntry {
  name: string;
  email: string;
  domain: string;
  count: number;
  lastAt: string;
  personId?: string;
  company?: string;
}

const GENERIC_DOMAINS = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "me.com", "live.com", "proton.me", "protonmail.com"]);
const domainOf = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";
/** "harrowby.example" → "harrowby"; "mail.anthropic.com" → "anthropic". */
const GENERIC_SUBDOMAIN = new Set(["mail", "email", "e", "news", "info", "notify", "notifications", "notification", "em", "m", "messages", "message", "mailer", "crm", "go", "click", "link", "links", "alerts", "alert", "support", "hello", "marketing", "newsletter", "reply", "noreply", "no-reply", "bounce", "bounces", "t", "mg", "sendgrid", "mailgun", "smtp", "post", "service", "services", "account", "accounts", "team", "app", "my", "www"]);
const orgOf = (domain: string) => (domain.split(".").filter((p) => !GENERIC_SUBDOMAIN.has(p))[0] ?? domain);

export function buildDirectory(index: IndexedMessage[], people: Person[], selfEmail?: string): DirectoryEntry[] {
  const byEmail = new Map<string, DirectoryEntry>();
  const me = selfEmail?.toLowerCase();
  for (const m of index) {
    if (m.sentByMe) continue;
    const email = m.fromEmail.toLowerCase();
    if (!email || email === me) continue; // notifications "from" my own address are not a correspondent
    const cur = byEmail.get(email);
    if (cur) { cur.count += 1; if (m.receivedAt > cur.lastAt) { cur.lastAt = m.receivedAt; if (m.fromName) cur.name = m.fromName; } }
    else byEmail.set(email, { name: m.fromName || email, email, domain: domainOf(email), count: 1, lastAt: m.receivedAt });
  }
  for (const p of people) {
    const email = p.email?.toLowerCase();
    if (!email) continue;
    const cur = byEmail.get(email);
    if (cur) { cur.personId = p.personId; cur.company = p.company; if (p.name) cur.name = p.name; }
    else byEmail.set(email, { name: p.name, email, domain: p.domain ?? domainOf(email), count: p.messageCount ?? 0, lastAt: p.lastSeenAt ?? "", personId: p.personId, company: p.company });
  }
  return [...byEmail.values()];
}

const STOP = new Set("pending review emails email inbox archive check search coming ignore mute future messages message like this these those ones stop showing clear dismiss resolve close mark snooze remind archive file tidy nudge draft write compose prepare shorter longer warmer formal casual the and for with from about what when where which who whom did does do have has had was were are is been being will would could should can any anything something everything all some my me our we you your they them their it its this that these those there here how why last first most recent did actually still yet just also please tell show find give make let know need want summarise summarize history relationship reply replied respond response draft write message email mail thread conversation news update status happened happening waiting owe owed promise promised said heard back since ago long time today yesterday week month year important missed away while out on in at to of by as an a or not no yes if so up off over under again ever never hasn hasnt haven havent isn isnt didn didnt wasn wasnt anyone someone nobody one ones thing things payment invoice issue problem support contact account order ticket".split(" "));

/** Lower-case, accent-free form used on both sides of every name comparison. */
const fold = (w: string): string => w.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** English or Spanish function word (Spanish compared accent-free) — never a name. */
const isStop = (w: string): boolean => STOP.has(w) || ES_STOP.has(foldSpanish(w));

/** Candidate name words from the question: @mentions first, then capitalised / unusual words. */
export function nameCandidates(text: string): string[] {
  // Unicode letters (José, Núñez) and accent-folded output, so "Jose" and "José" resolve the same entry.
  const mentions = [...text.matchAll(/@(\p{L}[\p{L}\w.'-]*)/gu)].map((m) => fold(m[1]!));
  const words = text.replace(/[@?¿¡,.!;:()"“”«»]/g, " ").split(/\s+/).filter(Boolean);
  const caps = words.filter((w, i) => /^\p{Lu}[\p{L}'’-]{1,}$/u.test(w) && (i > 0 || !isStop(w.toLowerCase()))).map(fold);
  const rest = words.map((w) => w.toLowerCase()).filter((w) => w.length >= 3 && !isStop(w) && /^\p{Ll}[\p{Ll}'’-]*$/u.test(w)).map(fold);
  return [...new Set([...mentions, ...caps.filter((w) => !isStop(w)), ...rest])];
}

/**
 * Resolve the question's target against the directory. A word matches an entry
 * when it equals / prefixes a name part, the organisation part of the domain, or
 * the company. Person-level hits (name) beat organisation-level hits (domain),
 * which beat weak sender-name hits. Distinct organisations → ambiguous.
 */
/** Words that describe many senders at once ("Irish", "Dublin", "Bank") — never enough on their own to pick an entity. */
const GENERIC_ENTITY_WORDS = new Set(["irish", "ireland", "dublin", "european", "national", "bank", "hospital", "hotel", "clinic", "service", "services", "support", "customer", "team", "group", "company", "limited", "ltd", "online", "digital", "global", "international", "office", "department", "centre", "center", "university", "college", "school", "city", "council", "insurance", "health", "care", "mobile", "energy", "property", "store", "shop"]);
export function resolveTarget(text: string, dir: DirectoryEntry[], extra: { decisions: Decision[]; waiting: WaitingItem[] }): { target?: AskTarget; ambiguous?: AskTarget[] } {
  const cands = nameCandidates(text);
  if (cands.length === 0) return {};
  type Hit = { entry: DirectoryEntry; score: number; by: AskTarget["matchedBy"]; word: string };
  const hits: Hit[] = [];
  const plain = text.normalize("NFD").replace(/\p{M}/gu, ""); // case kept, accents dropped (candidates are folded)
  const isCap = (w: string) => new RegExp(`(^|[^\\p{L}])${w[0]!.toUpperCase()}${w.slice(1)}`, "u").test(plain);
  for (const e of dir) {
    const parts = fold(e.name).split(/[\s,/&()-]+/).filter((p) => p.length >= 2);
    const org = orgOf(e.domain);
    const company = e.company ? fold(e.company) : "";
    for (const w of cands) {
      const exactPart = parts.includes(w);
      // Partial typing only ("Harrowb" → harrowby); never the reverse ("bluewhale" must not hit "blue").
      const prefixPart = !exactPart && w.length >= 4 && parts.some((p) => p.length > w.length && p.startsWith(w));
      const cap = isCap(w) || text.includes(`@${w}`);
      // Prefix matches on the organisation only for capitalised words ("Harrowb" → harrowby); bare words must equal it exactly.
      const orgHit = org === w || (cap && w.length >= 4 && org.startsWith(w)) || (company && (company === w || company.split(/\s+/).includes(w)));
      if (!exactPart && !prefixPart && !orgHit) continue;
      // Bare lowercase common-ish words only count when they hit an organisation exactly (harrowby, kobu, anthropic).
      if (!cap && !orgHit) continue;
      const base = exactPart ? 10 : prefixPart ? 6 : 0;
      const score = base + (orgHit ? 8 : 0) + (e.personId ? 3 : 0) + Math.min(3, Math.log10(e.count + 1) * 2) + w.length / 10;
      hits.push({ entry: e, score, by: text.includes(`@${w}`) ? "mention" : e.personId && exactPart ? "person" : company && orgHit ? "company" : exactPart || prefixPart ? "sender" : "domain", word: w });
    }
  }
  // Today cards / Waiting counterparts whose person isn't in the index yet (edge: new sender).
  for (const d of extra.decisions) for (const w of cands) if (fold(d.person.name).split(/\s+/).includes(w) || (d.company ? fold(d.company) : undefined) === w) hits.push({ entry: { name: d.person.name, email: d.sourceRef.sender.toLowerCase(), domain: domainOf(d.sourceRef.sender), count: 1, lastAt: d.sourceRef.receivedAt, company: d.company }, score: 9, by: "person", word: w });
  // Entries hit only through a generic word ("Irish" → Irish Rail) are not resolutions.
  const specific = hits.filter((h) => !GENERIC_ENTITY_WORDS.has(h.word) || hits.some((o) => o.entry.email === h.entry.email && !GENERIC_ENTITY_WORDS.has(o.word)));
  hits.splice(0, hits.length, ...specific);
  if (hits.length === 0) return {};
  hits.sort((a, b) => b.score - a.score);
  const best = hits[0]!;
  // Organisation-wide question ("Harrowby", "KOBU"): if the winning word hit via org/company, group every mailbox in that domain.
  const orgWide = best.by === "company" || best.by === "domain" || (!best.entry.personId && hits.filter((h) => h.word === best.word && orgOf(h.entry.domain) === orgOf(best.entry.domain)).length > 1);
  if (orgWide && !GENERIC_DOMAINS.has(best.entry.domain)) {
    const same = [...new Set(hits.filter((h) => orgOf(h.entry.domain) === orgOf(best.entry.domain)).map((h) => h.entry.email))];
    const label = best.entry.company ?? best.entry.name.replace(/\s*<.*$/, "");
    return { target: { label, emails: same, domain: best.entry.domain, matchedBy: best.by === "mention" ? "mention" : "domain" } };
  }
  // Distinct people (different mailbox AND different name) with close scores → ambiguous.
  const rivals = hits.filter((h) => h.entry.email !== best.entry.email && h.entry.name.toLowerCase() !== best.entry.name.toLowerCase() && best.score - h.score < 2 && h.word === best.word);
  const toTarget = (h: Hit): AskTarget => ({ label: h.entry.name, emails: [h.entry.email], domain: GENERIC_DOMAINS.has(h.entry.domain) ? undefined : h.entry.domain, personId: h.entry.personId, matchedBy: h.by });
  if (rivals.length > 0 && best.by !== "mention") return { ambiguous: [best, ...rivals].slice(0, 4).map(toTarget) };
  return { target: toTarget(best) };
}

/** Full route: intent + target, inheriting the session target for follow-ups. */
export function route(text: string, ctx: { dir: DirectoryEntry[]; decisions: Decision[]; waiting: WaitingItem[]; session: { target?: AskTarget; hasDraft: boolean } }): RouteResult {
  const { intent, instruction } = classifyIntent(text, ctx.session.hasDraft);
  const force = RE.force.test(text);
  if (intent === "revise") return { intent, instruction, force, target: ctx.session.target };
  const resolved = resolveTarget(text, ctx.dir, { decisions: ctx.decisions, waiting: ctx.waiting });
  if (resolved.ambiguous) return { intent, ambiguous: resolved.ambiguous, force };
  let target = resolved.target;
  const named = !target ? [...text.matchAll(/(?:^|\s)[@¿¡]?(\p{Lu}[\p{L}'’&-]{2,})/gu)].map((m) => m[1]!).find((w, i) => i > 0 || !ES_STOP.has(foldSpanish(w)) && !/^(What|Who|When|Where|Did|Does|Do|Is|Are|Has|Have|Draft|Summarise|Summarize|Tell|Find|Show|Anything|Any|Make|Was|Were|Ignore|Clear|Remind|The|My|Can|Could|Would|Should|How|Why|Check|Search|Look|Please|Now|Also|And|But)$/.test(w)) : undefined;
  // Follow-up without a name ("draft a reply", "what did they say?") → the conversation's current target.
  // A NAMED thing that failed to resolve never inherits: context is a hint for pronouns, not evidence for a fresh search.
  if (!target && !named && ctx.session.target && (intent === "draft" || intent === "action" || intent === "schedule" || intent === "more" || intent === "detail" || REFERS_BACK.test(text) || REFERS_BACK_ES.test(foldSpanish(text)) || ["state", "history", "last_contact", "owed_by_me", "find", "unknown"].includes(intent) && text.trim().split(/\s+/).length <= 8)) {
    target = { ...ctx.session.target, matchedBy: "session" };
  }
  return { intent, target, instruction, force, unresolvedName: !target && named && ["state", "history", "last_contact", "owed_by_me", "find", "draft", "waiting", "topic", "schedule"].includes(intent) ? named : undefined };
}


/* ───────────────────────── turn classification (conversation frame) ───────────────────────── */

export type TurnKind = "continue" | "refine" | "switch" | "clarify" | "back";
export interface TurnClass { kind: TurnKind; /** content terms of THIS question only */ terms: string[]; /** for "back": what to go back to */ backTerms: string[] }
const BACK_RE = /\b(go back to|back to|return to|switch back to|earlier one about|the previous (one|topic|search))\b/i;
const SWITCH_RE = /^(ok(ay)?[,.!]?\s*)?(another (topic|thing|question)|new (topic|question)|different (topic|question)|something else|separately|unrelated|moving on|next,?\s|now,?\s|changing (topic|subject)|on another note)/i;
const REFINE_START = /^(what about|and |also |it was (about|from|with|regarding)|that was (about|from|with)|the one (about|from|with)|specifically|more (precisely|specifically)|only the|just the|any of (those|them)|among (those|them)|within (those|them)|narrow|refine|in particular)/i;
const PRONOUN_ONLY = /\b(it|that|this|they|them|he|she|those|these|there)\b/i;
/**
 * Classify a turn against the active retrieval context BEFORE any search, so old search terms
 * never leak into an unrelated question. `lastTerms` = the active search's terms (if any).
 */
export function classifyTurn(text: string, ctx: { hasObject: boolean; lastTerms: string[]; terms: string[] }): TurnClass {
  const t = text.trim();
  const terms = ctx.terms;
  if (BACK_RE.test(t)) return { kind: "back", terms, backTerms: terms };
  if (SWITCH_RE.test(t)) return { kind: "switch", terms, backTerms: [] };
  const overlap = terms.filter((x) => ctx.lastTerms.includes(x)).length;
  if (REFINE_START.test(t) && ctx.lastTerms.length) return { kind: "refine", terms, backTerms: [] };
  const short = t.split(/\s+/).length <= 5 && !/[A-Z][a-z]{2,}/.test(t.slice(1));
  if (terms.length === 0 || (PRONOUN_ONLY.test(t) && terms.length <= 1) || (short && terms.length <= 1)) return { kind: ctx.hasObject ? "continue" : "clarify", terms, backTerms: [] };
  // New detail about the same topic (shares a term, or is short and pronoun-anchored) → refine; otherwise a fresh topic.
  if (ctx.lastTerms.length && (overlap >= 1 || (PRONOUN_ONLY.test(t) && terms.length <= 3))) return { kind: "refine", terms, backTerms: [] };
  return { kind: ctx.lastTerms.length || ctx.hasObject ? "switch" : "switch", terms, backTerms: [] };
}
