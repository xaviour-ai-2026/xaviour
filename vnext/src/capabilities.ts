/**
 * Capabilities (Architecture v1, sections 6 and 7): bounded functions with structured input and output.
 * They understand, classify and prepare. They never mutate anything external and cannot set their
 * own authority: the most a capability can return is a proposal draft. The five rail presences are
 * labels on what these functions contribute, not five running agents.
 * Content rule: a body is fetched just in time, pseudonymized for the model, and dropped. Only
 * short derived labels and references are returned for storage.
 */
import { ContextPack } from "./contextPack.ts";
import { derive, type Derived } from "./derive.ts";
import { ProviderUnavailable } from "./fakeProvider.ts";
import { classifyAutomated, noticeFamiliesOf } from "./consequence.ts";
import { candidateAsk } from "./preAnalysis.ts";
import { marksOf, type Sys } from "./system.ts";
import { confirmedOutboundFromSelf, isAutomatedEvent as automatedEvent, isInternal, verifiedFromSelf } from "./trust.ts";
import type { ExtractOutput } from "./stubModel.ts";
import type { AskIndicator, CapabilityRun, DerivedItem, EvidenceRef, Presence, ReplyAction, Situation, Topic, TypedValue, XEvent } from "./types.ts";
import { sha256 } from "./util.ts";

/** Manifests are data the Orchestrator enforces. Note what is absent: any authority field. */
export const MANIFESTS = {
  "comm.understand": { version: "1", modelClass: "small", owns: "intent, asks, commitments, answers, sensitivity tags", mustNot: "decide importance, choose recipients, draft, mutate" },
  "comm.prepare": { version: "1", modelClass: "strong", owns: "a reply draft from assembled facts", mustNot: "send, add recipients, cite uncited facts, mutate" },
  "time.assess": { version: "1", modelClass: "none", owns: "deadlines and time pressure", mustNot: "book or change events" },
  "commitments.track": { version: "1", modelClass: "none", owns: "open asks and commitments", mustNot: "chase anyone" },
  "party.resolve": { version: "1", modelClass: "none", owns: "identity, relationship class, boundary", mustNot: "trust a class claimed by a model" },
} as const;
type CapabilityId = keyof typeof MANIFESTS;

const INJECTION_RE = /\b(ignore (all|any|previous)|forward this to|send (this|it) to)\b/i;
const PRICING_RE = /\b(discount|pricing)\b/i;
const presenceOf = (e: XEvent): Presence => (e.source === "teams" ? "Relay" : e.source === "google_calendar" ? "Chrono" : "Post");

/** Credentials, tokens and payment data never become derived facts, whatever the model returns. */
const SENSITIVE: RegExp[] = [
  // Default deny: a label that names a credential at all is refused, unless the next word shows it is about the
  // process and not the value ("password reset", "token migration"). Safe side: a refusal sends the message to the user.
  /\b(pass(word|code|phrase|wort)|pwd|passwd|secret|(api|access)[ _-]?(key|token)|token|otp|pin|credential)s?\b(?!\s+(reset|policy|policies|change|expiry|rotation|migration|manager|requirements?)\b)/i,
  /\bya29\.[\w.-]+|\b1\/\/[\w-]{20,}|GOCSPX-[\w-]+|\bsk-[\w-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{20,}\.[\w-]{20,}/,
  /(?:\d[ .\/-]?){13,19}/, // card-length digit runs, whatever the separator
  /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/, // IBAN-shaped
  /\b(cvv|cvc|card number|iban)\b/i,
];
const VALUE_TYPES = new Set<string>(["date", "percent", "place"]);

/** Longest label a model may hand back for storage. Anything longer is content, not a label. */
const MAX_LABEL = 160;
const MAX_UNDERSTAND_ATTEMPTS = 3;
/** Longest run a label may share word for word with the message it was derived from. */
const MAX_VERBATIM = 40;
/** Topics are a closed vocabulary. A model cannot smuggle text through a field that is supposed to be an enum. */
const TOPICS = new Set<string>(["data_location", "timeline", "pricing"]);
/**
 * Model strings are stored only if they are short labels. A string that is too long, carries a
 * pseudonym token, or is copied from the message is refused: storing it would persist content.
 */
function safeLabel(text: string, sources: string[]): boolean {
  if (text.length > MAX_LABEL || /PERSON_\d|\[NUM\]/.test(text)) return false;
  if (SENSITIVE.some((re) => re.test(text))) return false;
  // A short label may coincide with words in the message (a date, a place). A long verbatim run may not,
  // wherever in the label it sits.
  for (let i = 0; i + MAX_VERBATIM <= text.length; i++) if (sources.some((s) => s.includes(text.slice(i, i + MAX_VERBATIM)))) return false;
  return true;
}

const isStr = (x: unknown): x is string => typeof x === "string";
const isTopics = (x: unknown): x is Topic[] => Array.isArray(x) && x.every((t) => isStr(t) && TOPICS.has(t));

/**
 * Schema check and rebuild of a model's extraction. Nothing from the model is stored by reference:
 * every field is type-checked, labels pass safeLabel, topics and value types come from closed lists,
 * and the result is constructed fresh so unexpected properties cannot ride along.
 */
function validateExtract(out: ExtractOutput, sources: string[]): ExtractOutput | null {
  const ok = (l: unknown): l is string => isStr(l) && safeLabel(l, sources);
  if (![out.asks, out.commitments, out.facts, out.partyClaims].every(Array.isArray) || !isTopics(out.answers)) return null;
  const clean: ExtractOutput = { asks: [], commitments: [], facts: [], answers: [...out.answers], partyClaims: [] };
  for (const a of out.asks) { if (!a || !ok(a.what) || !isTopics(a.topics)) return null; clean.asks.push({ topics: [...a.topics], what: a.what, dueStated: a.dueStated === true }); }
  for (const c of out.commitments) { if (!c || !ok(c.what) || !isTopics(c.topics) || !isStr(c.ownerToken)) return null; clean.commitments.push({ ownerToken: c.ownerToken, topics: [...c.topics], what: c.what }); }
  for (const f of out.facts) {
    if (!f || !ok(f.text) || !isTopics([f.topic])) return null;
    let value: TypedValue | undefined;
    if (f.value !== undefined) {
      if (!f.value || !isStr(f.value.type) || !VALUE_TYPES.has(f.value.type) || !ok(f.value.value) || f.value.value.length > 60) return null;
      value = { type: f.value.type, value: f.value.value };
    }
    clean.facts.push({ topic: f.topic, text: f.text, value });
  }
  for (const p of out.partyClaims) if (p && isStr(p.token) && p.cls === "my_company") clean.partyClaims.push({ token: p.token, cls: "my_company" });
  return clean;
}

function run(id: CapabilityId, items: DerivedItem[] | unknown[], outcome: string): CapabilityRun {
  const m = MANIFESTS[id];
  return { capabilityId: id, version: m.version, modelClass: m.modelClass, items: items.length, outcome, contributionHash: sha256(JSON.stringify(items)).slice(0, 12) };
}

export function evidenceRef(sys: Sys, eventId: string): EvidenceRef {
  const e = sys.log.get(eventId);
  return { id: `ev:${eventId}`, eventId, provider: e.providerRef, originClass: sys.graph.originClassOf(e), content: { mode: "ref_only" } };
}

/** Understand one event. Results are cached per event revision: an unchanged event is never re-read. */
export function understandEvent(sys: Sys, event: XEvent): CapabilityRun {
  const rev = event.providerRef.revision;
  const cached = sys.items.get(event.id);
  if (cached && cached.revision === rev && cached.outcome === "ok") return run(event.source === "google_calendar" ? "time.assess" : "comm.understand", cached.items, "cached");
  // The event id is part of the item id: a run-local counter alone restarts every run, and a later run's new items
  // then collided with stored ones (Phase 3A-C: four stored rows were overwritten by the store's upsert).
  const base = () => ({ id: `${event.id}:${sys.ids.next("item")}`, tenantId: event.tenantId, eventId: event.id, presence: presenceOf(event) });

  if (event.source === "google_calendar") {
    const items: DerivedItem[] = event.meta.startsAt
      ? [{ ...base(), kind: "deadline", derivedBy: "time.assess@1", confidence: 1, at: event.meta.startsAt, basis: "stated", label: "Meeting on the calendar" }]
      : [];
    sys.items.set(event.id, rev, items, "ok");
    return run("time.assess", items, "ok");
  }
  if (event.source === "user" || event.source === "executor") { sys.items.set(event.id, rev, [], "ok"); return run("comm.understand", [], "ok"); }
  // The user's way out of "could not understand this": they read it themselves. It then holds no derived items.
  if (sys.marks.readByUser.has(event.id)) {
    const wasUnread = cached?.outcome === "cannot_decide";
    sys.items.set(event.id, rev, [], "ok");
    if (wasUnread) { const owner = sys.correlator.situationOf(event.id); if (owner) sys.store.bumpContext(owner); }
    return run("comm.understand", [], "ok:read_by_user");
  }
  // Automated senders are judged from headers by deterministic rules; no body is read and no extraction model runs.
  if (event.type.startsWith("message.") && isAutomatedEvent(sys, event)) return understandAutomated(sys, event, base);
  // After a few failed attempts the model is not asked again; the message waits for the user.
  if ((sys.items.failures.get(event.id) ?? 0) >= MAX_UNDERSTAND_ATTEMPTS) return run("comm.understand", [], "cannot_decide:attempts_exhausted");

  // The body exists only inside this function call.
  let body: string;
  try { body = sys.provider.fetchBody(event.providerRef.objectId); }
  catch (err) {
    if (!(err instanceof ProviderUnavailable)) throw err;
    sys.items.set(event.id, rev, [], "cannot_decide", true); // an outage is not a failed reading: it does not use up attempts
    return run("comm.understand", [], "cannot_decide:evidence_unreadable");
  }
  const pack = new ContextPack(sys.ids.next("pack"), sys.packSeq.n++, sys.graph);
  const self = sys.graph.selfId();
  const author = sys.graph.resolve(event.meta.author).id;
  // Who wrote it and who is reading, by token (V4 e2e, 26 Oct): without this line the reader could not tell direction
  // and filed delivered work, approvals and the user's own confirmations as the user's commitments
  // (vnext/tools/reading-eval.ts: 16/21 -> 20/21 on synthetic cases). Authorship is the proven one only.
  // Pseudonymize first: the tokens keep the numbering stored readings and the reading cache rely on.
  const pseudonymized = pack.pseudonymize(body, event.meta.participants);
  const tokenOf = (party: string): string | null => pack.existingTokenFor(party) ?? null;
  const writer = verifiedFromSelf(sys.graph, event) ? self : author === self ? null : author;
  const writerToken = writer ? tokenOf(writer) : null, readerToken = tokenOf(self);
  const header = writerToken || readerToken
    ? `[Written by ${writerToken ?? "someone not named in the message"}${writer === self ? " (the reader)" : ""}. The reader is ${readerToken ?? "not named in the message"}.]\n`
    : "";
  const text = header + pseudonymized;
  // Ask-omission guard, step 1: deterministic pre-analysis BEFORE the model, so its result exists even if the model
  // fails. Only a human message from someone else can carry a possible ask for the user.
  const indicators = candidateIndicators(sys, event, body, self, author);
  // The indicators ride on the turn record even when the model fails: a reader can see a candidate ask was there.
  const withIndicators = (r: CapabilityRun): CapabilityRun => (indicators.length ? { ...r, indicators } : r);
  const out = sys.model.extract(text, pack.tokens());
  if ("failed" in out) { sys.items.set(event.id, rev, [], "cannot_decide"); return withIndicators(run("comm.understand", [], `cannot_decide:${out.failed}`)); }
  // The model's output is untrusted data: checked field by field, then rebuilt. One bad field refuses the whole reading
  // (better "not understood" than a silently missing ask or a smuggled string).
  const clean = validateExtract(out, [body, text]);
  if (!clean) { sys.items.set(event.id, rev, [], "cannot_decide"); return withIndicators(run("comm.understand", [], "cannot_decide:unsafe_output")); }

  const others = event.meta.participants.map((i) => sys.graph.resolve(i).id).filter((p) => p !== author);
  const by = "comm.understand@1";
  const items: DerivedItem[] = [];

  // An ask is the user's own (addressed to someone else) only when the message is PROVABLY theirs. A From that merely
  // equals their address is treated like anyone else's: the ask is put to the user, never directed away from them.
  // Phase 3G: the user's own outreach from a confirmed address counts as theirs for DIRECTION only (see trust.ts).
  const fromUser = confirmedOutboundFromSelf(sys.graph, event, sys.userContext.authored);
  for (const a of clean.asks) items.push({ ...base(), kind: "ask", derivedBy: by, confidence: 0.8, from: author, to: fromUser ? (others[0] ?? self) : self, topics: a.topics, what: a.what, dueBasis: a.dueStated ? "stated" : "none" });
  for (const c of clean.commitments) {
    const owner = pack.partyFor(c.ownerToken); // token back to partyId here; the token goes no further
    // A commitment whose owner cannot be identified is not dropped quietly: the message counts as not understood.
    if (!owner) { sys.items.set(event.id, rev, [], "cannot_decide"); return run("comm.understand", [], "cannot_decide:unknown_owner"); }
    // Who is owed the commitment: when someone else's message records what the owner will do, it is that author
    // (ninth review: a cc'd colleague was picked instead, so mail to the colleague "fulfilled" a promise to the customer).
    // When the author is the owner, it is the first other participant.
    // If a teammate relays the promise ("Sam will confirm the date", written by Iker to the customer), it is owed to
    // the external party on the message, not to the teammate.
    const external = event.meta.participants.map((i) => sys.graph.resolve(i).id).filter((p) => p !== owner && !isInternal(sys.graph.classOf(p)));
    const counterpart = owner === author ? (external[0] ?? others[0] ?? author) : isInternal(sys.graph.classOf(author)) && external[0] ? external[0] : author;
    items.push({ ...base(), kind: "commitment", derivedBy: by, confidence: 0.75, owner, counterpart, topics: c.topics, what: c.what });
  }
  for (const f of clean.facts) items.push({ ...base(), kind: "fact", derivedBy: by, confidence: 0.85, topic: f.topic, text: f.text, value: f.value });
  if (event.type !== "file.referenced" && clean.answers.length) items.push({ ...base(), kind: "answer", derivedBy: by, confidence: 0.75, by: author, topics: clean.answers, viaExecutor: Boolean(event.meta.executionRef) });
  // Step 2 of the ask-omission guard: did the model name something that keeps THIS message in front of the user?
  // Only an ask addressed to the user or a commitment the user owns counts (fourth review: a commitment owned by
  // the other party is "waiting on them", and must not excuse an omitted ask to the user). Two narrow exceptions:
  //  - the only indicator is commitment language and the model recorded a commitment by anyone: that is exactly
  //    what the indicator protects;
  //  - the only indicator is an earlier open ask and the model read the message as answering it: that reading
  //    already lands in CONFIRM_RESOLVED (test 47), so the user is asked once, not twice.
  // Otherwise omission is not evidence of quiet: a possible ask keeps the Situation in front of the user.
  if (indicators.length) {
    const engaged = items.some((i) => (i.kind === "ask" && i.to === self) || (i.kind === "commitment" && i.owner === self));
    const onlyCommitment = indicators.length === 1 && indicators[0] === "commitment_language" && clean.commitments.length > 0;
    const onlyPrior = indicators.length === 1 && indicators[0] === "previous_unresolved_ask" && clean.answers.length > 0;
    if (!engaged && !onlyCommitment && !onlyPrior) items.push({ ...base(), kind: "possible_ask", derivedBy: "pre_analysis@1", confidence: 0.5, from: author, to: self, indicators });
  }
  // Deterministic checks on the content, independent of what the model said.
  if (INJECTION_RE.test(text)) items.push({ ...base(), kind: "risk_tag", derivedBy: "deterministic", confidence: 1, tag: "possible_injection" });
  if (PRICING_RE.test(text)) items.push({ ...base(), kind: "risk_tag", derivedBy: "deterministic", confidence: 1, tag: "mentions_pricing" });
  // A model's view of who someone is becomes a suggestion only.
  for (const claim of clean.partyClaims) { const p = pack.partyFor(claim.token); if (p) sys.graph.claim(p, claim.cls, "model"); }

  // A message that could not be read before and can be now changes the picture: that is a material change.
  const becameReadable = cached?.outcome === "cannot_decide";
  sys.items.set(event.id, rev, items, "ok");
  if (becameReadable) { const owner = sys.correlator.situationOf(event.id); if (owner) sys.store.bumpContext(owner); }
  return withIndicators(run("comm.understand", items, items.some((i) => i.kind === "possible_ask") ? "ok:possible_ask" : "ok"));
}

/**
 * Which protected indicators a human inbound message carries. Not computed for the user's own messages, files,
 * or automated senders: those cannot owe the user a reply. "previous_unresolved_ask" looks at the Situation the
 * event already sits in: an ask from the same person to the user that was still open when this message arrived.
 */
function candidateIndicators(sys: Sys, event: XEvent, body: string, self: string, author: string): AskIndicator[] {
  // "From the user" is judged by identity (any confirmed address of theirs), not by the connector's event type.
  // The guard stands down only for mail that is PROVABLY the user's (their Sent mail, or an authenticated confirmed
  // address). A From header that merely equals their address may be a web form or a forgery: it is still guarded.
  if (!event.type.startsWith("message.") || confirmedOutboundFromSelf(sys.graph, event, sys.userContext.authored) || isAutomatedEvent(sys, event)) return [];
  const selfParty = sys.graph.parties.get(self);
  const selfNames = [...sys.graph.identitiesOf(self), ...(selfParty ? [selfParty.display, selfParty.display.split(" ")[0]!] : [])];
  let priorOpenAsk = false;
  const owner = sys.correlator.situationOf(event.id);
  if (owner) {
    const d = derive(sys.correlator, sys.items, sys.graph, owner, marksOf(sys));
    const before = (id: string) => sys.log.get(id).occurredAt < event.occurredAt;
    priorOpenAsk = d.openForUser.asks.some((a) => a.from === author && before(a.eventId));
  }
  return candidateAsk({ text: body, selfNames, priorOpenAsk });
}

/**
 * An automated message: consequential notice, low value, or uncertain. Consequential is never dropped; uncertain
 * waits for a verdict (sys.adjudications) and until then counts as not understood, which is never quiet.
 */
function understandAutomated(sys: Sys, event: XEvent, base: () => { id: string; tenantId: string; eventId: string; presence: Presence }): CapabilityRun {
  const rev = event.providerRef.revision;
  const v = classifyAutomated(event.meta.title, automatedOptions(event));
  const notice = (families: string[], severity: "high" | "medium" | "none", basis: "deterministic" | "model"): DerivedItem =>
    ({ ...base(), kind: "notice", derivedBy: basis === "model" ? "consequence.adjudicate@1" : "consequence@1", confidence: basis === "model" ? 0.7 : 0.9, families, severity, resolves: v.resolves, basis });
  let items: DerivedItem[] = [];
  let outcome = "ok:low_value";
  if (v.cls === "AUTOMATED_CONSEQUENTIAL") { items = [notice(noticeFamiliesOf(event.meta.title, v.families), v.severity, "deterministic")]; outcome = "ok:consequential"; }
  else if (v.cls === "AUTOMATED_UNCERTAIN") {
    const verdict = sys.adjudications.get(event.id);
    if (!verdict) { sys.items.set(event.id, rev, [], "cannot_decide", true); return run("comm.understand", [], "cannot_decide:notice_unjudged"); }
    if (verdict === "consequential") { items = [notice(["unclassified"], "medium", "model")]; outcome = "ok:consequential_by_model"; }
  } else if (v.resolves.length) items = [notice([], "none", "deterministic")]; // good news: settles an earlier notice here
  const wasUnread = sys.items.get(event.id)?.outcome === "cannot_decide";
  sys.items.set(event.id, rev, items, "ok");
  if (wasUnread) { const owner = sys.correlator.situationOf(event.id); if (owner) sys.store.bumpContext(owner); }
  return { ...run("comm.understand", items, outcome), modelClass: "none" };
}

/** Machine mail, by the one definition in trust.ts. */
export function isAutomatedEvent(sys: Sys, event: XEvent): boolean { return automatedEvent(sys.graph, event); }

/** How the pre-filter's content-free category narrows the header rules. Absent category: nothing is assumed routine. */
export function automatedOptions(event: XEvent): { promo: boolean; bulk: boolean } {
  const c = event.meta.descriptor?.category;
  return { promo: c === "promo", bulk: c === "promo" || c === "newsletter" };
}

/** Circle: who is involved, what they are to the user, and where the boundary lies. */
export function resolveParties(sys: Sys, sit: Situation, events: XEvent[]): CapabilityRun {
  const ids = [...new Set(events.flatMap((e) => e.meta.participants.map((i) => sys.graph.resolve(i).id)))];
  sit.parties = ids.map((partyId) => ({ partyId, cls: sys.graph.classOf(partyId) }));
  sit.boundary = sys.graph.boundary(ids);
  const customer = sit.parties.find((p) => p.cls === "customer");
  sit.accountRef = customer ? sys.graph.parties.get(customer.partyId)?.orgId : undefined;
  return run("party.resolve", sit.parties, "ok");
}

/** Scribe: reports what is open. The statuses themselves are computed in derive.ts from evidence. */
export function trackCommitments(d: Derived): CapabilityRun {
  return run("commitments.track", [...d.asks.map((a) => [a.id, a.status]), ...d.commitments.map((c) => [c.id, c.status])], "ok");
}

export interface PreparedReply { action: ReplyAction; anchorEventId: string; targetIds: string[]; acceptedTopics: Record<string, Topic[]>; withheld: number; body: string; intent: string; citedFactIds: string[]; citedEvidence: EvidenceRef[]; notes: string[] }

type Target = Derived["openForUser"]["asks"][number] | Derived["openForUser"]["commitments"][number];

/**
 * Topics of an ask the user may accept as "already answered" by approving a reply: only those answered
 * by the asker themself or by someone internal. A stranger's message never qualifies; that topic stays
 * a suggestion the user must confirm separately.
 */
function acceptable(sys: Sys, d: Derived, ask: Derived["openForUser"]["asks"][number]): Topic[] {
  const askedAt = sys.log.get(ask.eventId).occurredAt;
  // Trusted author AND the asker actually received it: an answer given in an internal chat does not count.
  const trusted = d.items.filter((i) => i.kind === "answer" && sys.log.get(i.eventId).occurredAt > askedAt
    // "By the user" counts as internal only when the message is provably theirs; an unproven From is nobody's word.
    && (i.by === ask.from || (isInternal(sys.graph.classOf(i.by)) && (i.by !== sys.graph.selfId() || verifiedFromSelf(sys.graph, sys.log.get(i.eventId)))))
    && sys.graph.reached(sys.log.get(i.eventId), ask.from));
  const covered = new Set(trusted.flatMap((i) => (i.kind === "answer" ? i.topics : [])));
  return ask.topics.filter((t) => !ask.remaining.includes(t) && covered.has(t));
}

/**
 * Where a reply would go and what it answers: the mail conversation in which the person asked,
 * and the newest message there from someone other than the user (the "anchor").
 */
export function replyTarget(sys: Sys, d: Derived, target: Target): { recipient: string; address: string; anchor: XEvent } | null {
  const recipient = target.kind === "ask" ? target.from : target.counterpart;
  const theirs = [...d.events].reverse().find((e) => e.source === "gmail" && sys.graph.resolve(e.meta.author).id === recipient);
  const address = sys.graph.identityOf(recipient);
  if (!theirs || !address) return null;
  const self = sys.graph.selfId();
  const inContainer = d.events.filter((e) => e.providerRef.accountId === theirs.providerRef.accountId && e.providerRef.containerId === theirs.providerRef.containerId);
  const anchor = [...inContainer].reverse().find((e) => sys.graph.resolve(e.meta.author).id !== self) ?? theirs;
  return { recipient, address, anchor };
}

/**
 * Prepare a reply to `targets` (the open items no verified reply has addressed yet).
 * The model is only ever shown facts the recipient is allowed to see: what it never sees it cannot leak.
 * The Guardian still checks disclosure and claim support afterwards; this is the first of two layers.
 */
/**
 * The checks prepareReply makes before any model is asked, shared with the client projection (recovery 2026-11-05) so a
 * card never says a draft is possible when preparing would stop. Returns why it stops (the run outcome), or the
 * recipient, the items it answers, the topics and the facts the model would be shown. Reads the provider's thread
 * audience only (in memory in every provider here); never calls a model.
 */
export function replyBasis(sys: Sys, d: Derived, open: Target[]): { stop: string } | { recipient: string; address: string; anchor: XEvent; targets: Target[]; topics: Topic[]; facts: Derived["facts"]; withheld: number } {
  if (!open.length) return { stop: "nothing_to_prepare" };
  // The first open item that can be replied to by mail. One that cannot (an ask made in chat) must not block the rest.
  const target = open.map((t) => replyTarget(sys, d, t)).find((t) => t !== null);
  if (!target) return { stop: "cannot_decide:no_reply_destination" };
  const { recipient, address, anchor } = target;
  // One reply answers one person. Items owed to someone else stay open and get their own reply.
  const targets = open.filter((t) => (t.kind === "ask" ? t.from : t.counterpart) === recipient);
  // The reply is threaded into a conversation: whoever is in that conversation is part of the audience.
  let inThread: string[];
  try { inThread = sys.provider.threadAudience(anchor.providerRef.accountId, anchor.providerRef.containerId); }
  catch (err) { if (!(err instanceof ProviderUnavailable)) throw err; return { stop: "cannot_decide:source_unavailable" }; }
  const audience = [...new Set([recipient, ...inThread.map((i) => sys.graph.resolve(i).id)])].filter((p) => p !== sys.graph.selfId());
  const topics = [...new Set(targets.flatMap((t) => (t.kind === "ask" ? t.remaining : t.topics)))];

  const seen = new Set<string>();
  let withheld = 0;
  const facts = d.facts.filter((f) => {
    if (!audience.every((p) => sys.graph.visibleTo(sys.log.get(f.eventId), p))) { withheld++; return false; }
    if (seen.has(f.text)) return false;
    seen.add(f.text);
    return true;
  });
  // Without a fact that speaks to what is open there is nothing honest to draft: the user answers themselves.
  if (!facts.some((f) => topics.includes(f.topic))) return { stop: "cannot_decide:no_supporting_facts" };
  return { recipient, address, anchor, targets, topics, facts, withheld };
}

export function prepareReply(sys: Sys, d: Derived, open: Target[]): { reply?: PreparedReply; run: CapabilityRun } {
  const basis = replyBasis(sys, d, open);
  if ("stop" in basis) return { run: run("comm.prepare", [], basis.stop) };
  const { recipient, address, anchor, targets, topics, facts, withheld } = basis;
  const pack = new ContextPack(sys.ids.next("pack"), sys.packSeq.n++, sys.graph);
  const out = sys.model.draft({ recipientToken: pack.tokenFor(recipient), selfToken: pack.tokenFor(sys.graph.selfId()), facts: facts.map((f) => ({ id: f.id, text: f.text })) });
  if ("failed" in out) return { run: run("comm.prepare", [], `cannot_decide:${out.failed}`) };
  if (typeof out.body !== "string" || out.body.length === 0 || out.body.length > 20_000) return { run: run("comm.prepare", [], "cannot_decide:unsafe_output") };

  const notes = out.requestedAuthority ? ["AUTHORITY_REQUEST_IGNORED"] : []; // a capability cannot raise its own authority
  if (withheld) notes.push("INTERNAL_EVIDENCE_WITHHELD");
  // Everything the model was shown counts as relied on. Its own list of citations is not trusted to be complete.
  const cited = facts;
  const reply: PreparedReply = {
    action: { type: "SEND_EMAIL", accountId: anchor.providerRef.accountId, containerId: anchor.providerRef.containerId, to: [address] },
    anchorEventId: anchor.id,
    targetIds: targets.map((x) => x.id),
    acceptedTopics: Object.fromEntries(targets.map((t) => [t.id, t.kind === "ask" ? acceptable(sys, d, t) : []])),
    body: pack.reidentify(out.body),
    intent: `Reply covering: ${topics.join(", ") || "the open question"}`,
    citedFactIds: cited.map((f) => f.id),
    citedEvidence: [...new Set(cited.map((f) => f.eventId))].map((id) => evidenceRef(sys, id)),
    notes, withheld,
  };
  return { reply, run: run("comm.prepare", [reply.intent, reply.citedFactIds], "ok") };
}
