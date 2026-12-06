/**
 * Guardian (Architecture v1, sections 9 and 10, amendment A1): a policy system, not an agent.
 * Every check here is deterministic and authoritative. It runs twice: "advisory" when a proposal
 * is prepared (from stored state and leases), and "authoritative" immediately before execution
 * (from a fresh read of the provider).
 * Freshness fails closed: a consequential external mutation is BLOCKED with SOURCE_NOT_FRESH when
 * the provider state cannot be freshly verified. An approval never overrides that.
 * A model's labels can only add caution: no check below accepts a model-claimed class or score.
 */
import { ProviderUnavailable } from "./fakeProvider.ts";
import type { Sys } from "./system.ts";
import { isInternal } from "./trust.ts";
import type { ActionType, FreshnessRequirement, GuardianResult, Proposal, Reason, Verdict } from "./types.ts";
import { sha256 } from "./util.ts";

/** What each action type needs to know about the provider before it may run. */
export const FRESHNESS: Record<ActionType, FreshnessRequirement> = {
  SEND_EMAIL: "required",
  CREATE_CALENDAR_EVENT: "required",
  CREATE_DRAFT: "advisory", // private and reversible: nothing leaves the mailbox
};

const RANK: Record<Verdict, number> = { PASS: 0, REQUIRE_USER: 1, REPLAN: 2, BLOCK: 3 };
/** Sign-offs and the lead-in assert nothing. Greeting and signature are exempt only in their exact form (see below). */
const BOILERPLATE = /^((best|kind|warm) )?regards,?$|^(best|thanks|thank you|many thanks|cheers),?$|^following up on your question:?$/i;
const STOP = new Set(["the", "and", "for", "you", "your", "our", "with", "that", "this", "are", "was", "will", "has", "have", "from", "about", "can", "also", "a", "an", "of", "to", "in", "on", "is", "it", "at", "by", "be", "as", "we", "i"]);
/** Words of a line. "15th" reads as "15": an ordinal suffix is not a new claim. */
const wordsOf = (s: string): string[] => (s.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1").match(/[a-z]+|\d+|%/g) ?? []).filter((w) => !STOP.has(w));
/** Hash of a line's words, so spacing or punctuation changes do not make a model's line look like a new one. */
export const lineHash = (line: string): string => sha256((line.toLowerCase().match(/[\p{L}\p{N}%]+/gu) ?? []).join(" ")).slice(0, 16);

/**
 * Unsupported-claim check. Every statement in the draft must be made of words that appear in the facts
 * it cites. It is lexical on purpose: deterministic, cheap, and strict, and it fails closed: a line it
 * cannot read (other alphabets, no recognisable words) counts as unsupported.
 * Exempt are only: a sign-off; a greeting made of a greeting word plus EXACTLY a name the system itself
 * uses for a recipient; and a signature that is EXACTLY the sender's name. Names are compared as the
 * strings the system substitutes, so any alphabet or an address used as a name works.
 * What a lexical check cannot catch: a new meaning built entirely from supported words. That is what the
 * optional verifier is for.
 * Returns hashes of the unsupported lines (never their text).
 */
export function unsupportedClaims(body: string, citedFactTexts: string[], recipientNames: string[], selfNames: string[]): string[] {
  const support = new Set(citedFactTexts.flatMap(wordsOf));
  const out: string[] = [];
  for (const raw of body.split(/\n+|(?<=[.!?])\s+/)) {
    const line = raw.trim().replace(/^[-*]\s*/, "");
    if (!line || BOILERPLATE.test(line)) continue;
    const greeting = line.match(/^(hi|hello|dear) (.+?)[,!]?$/i);
    if (greeting && recipientNames.includes(greeting[2]!)) continue;
    const signed = line.match(/^(?:(?:thanks|best|regards|cheers),? )?(.+)$/i);
    if (signed && selfNames.includes(signed[1]!)) continue;
    // Anything outside plain ASCII is unreadable to this check: fail closed.
    const words = wordsOf(line);
    const readable = /^[\x20-\x7E]+$/.test(line) && words.length > 0;
    if (!readable || !words.every((w) => support.has(w))) out.push(lineHash(line));
  }
  return out;
}

export function check(sys: Sys, proposal: Proposal, mode: "advisory" | "authoritative", body: string | null): GuardianResult {
  const reasons: Reason[] = [];
  let verdict: Verdict = "PASS";
  const raise = (v: Verdict, code: string, checkId: string, detail: string) => {
    reasons.push({ code, checkId, detail });
    if (RANK[v] > RANK[verdict]) verdict = v;
  };
  const sit = sys.store.get(proposal.situationId);
  const { action } = proposal;
  const linked = sys.correlator.eventsOf(sit.id);

  // 1. Binding: the proposal acts for this Situation's owner, on an account that owner holds.
  const owner = sys.executor.accounts.get(action.accountId);
  if (!owner || owner.tenantId !== sit.tenantId || owner.userId !== sit.userId) raise("BLOCK", "ACCOUNT_MISMATCH", "binding", "Account does not belong to the Situation's owner.");

  // 2. Destination: the reply goes into a container this Situation's evidence came from.
  if (!linked.some((e) => e.providerRef.containerId === action.containerId && e.providerRef.accountId === action.accountId)) {
    raise("BLOCK", "DESTINATION_NOT_IN_SITUATION", "destination", "Destination container is not part of this Situation.");
  }

  // 3. Freshness. Advisory: leases. Authoritative: a real re-read of everything the proposal relies on.
  const reliedAccounts = [...new Set([action.accountId, ...proposal.citedEvidence.map((e) => e.provider.accountId)])];
  const required = FRESHNESS[action.type] === "required";
  let fresh = true;
  let participants: string[] = [];
  let inThread: string[] = [];
  // A source that needs reconnecting, or was never checked, is not fresh however reachable it looks.
  const unusable = reliedAccounts.some((a) => !sys.leases.get(a) || sys.leases.get(a)!.reauthRequired);
  if (mode === "authoritative" && unusable) {
    fresh = false;
    raise(required ? "BLOCK" : "REQUIRE_USER", "SOURCE_NOT_FRESH", "freshness", "A source this proposal relies on is disconnected or was never checked.");
  } else if (mode === "advisory") {
    fresh = reliedAccounts.every((a) => sys.leases.isLive(a));
    if (fresh) {
      try { participants = sys.provider.threadParticipants(action.accountId, action.containerId); inThread = sys.provider.threadAudience(action.accountId, action.containerId); }
      catch (err) { if (!(err instanceof ProviderUnavailable)) throw err; fresh = false; }
    }
    if (!fresh) raise("REQUIRE_USER", "SOURCE_NOT_FRESH", "freshness", "A source this proposal relies on is not current; it cannot be executed until it is.");
  } else {
    try {
      const now = sys.provider.containerObjectIds(action.accountId, action.containerId);
      if (now.length === 0) raise("BLOCK", "DESTINATION_GONE", "destination", "The destination no longer exists.");
      // Anything in the container that the event log has not seen means the context moved on.
      // Seen-but-not-yet-processed counts as unseen: the Situation has not taken it into account.
      if (now.some((id) => !sys.log.knowsObject(id) || !sys.correlator.situationOf(sys.log.byObject(id)!.id))) raise("REPLAN", "CONTAINER_CHANGED", "already_replied", "New activity in the conversation since this was prepared.");
      for (const ev of proposal.citedEvidence) {
        if (sys.provider.revisionOf(ev.provider.objectId) !== ev.provider.revision) raise("REPLAN", "EVIDENCE_CHANGED", "freshness", "Cited evidence changed at the source.");
      }
      participants = sys.provider.threadParticipants(action.accountId, action.containerId);
      inThread = sys.provider.threadAudience(action.accountId, action.containerId);
    } catch (err) {
      if (!(err instanceof ProviderUnavailable)) throw err;
      fresh = false;
      // Fail closed for consequential external mutations. Approval does not substitute for freshness.
      raise(required ? "BLOCK" : "REQUIRE_USER", "SOURCE_NOT_FRESH", "freshness", "Provider state could not be freshly verified.");
    }
  }

  // 4. Recipients: only people who are participants of that conversation. Never taken from content.
  // Skipped only when the participants could not be read; freshness has then already been raised above.
  if (fresh && action.to.some((r) => !participants.map((p) => p.toLowerCase()).includes(r.toLowerCase()))) {
    raise("BLOCK", "RECIPIENT_NOT_PARTICIPANT", "recipients", "A recipient is not a participant of this conversation.");
  }

  // 5. Recipient class from trusted provenance only. External recipients always need the user.
  const recipients = action.to.map((r) => sys.graph.resolve(r).id);
  const recipientClasses = recipients.map((r) => sys.graph.classOf(r));
  if (recipientClasses.some((c) => !isInternal(c))) raise("REQUIRE_USER", "EXTERNAL_RECIPIENT", "recipient_class", "At least one recipient is outside the company.");

  // 6. Disclosure: evidence a recipient is not allowed to see must not be relied on.
  //    The audience is the recipients AND everyone already in the conversation the reply is threaded into.
  const audience = [...new Set([...recipients, ...inThread.map((i) => sys.graph.resolve(i).id)])].filter((p) => p !== sys.graph.selfId());
  const leaking = proposal.citedEvidence.filter((e) => audience.some((r) => !sys.graph.visibleTo(sys.log.get(e.eventId), r)));
  if (leaking.length) raise("REPLAN", "INTERNAL_EVIDENCE_CITED", "disclosure", `${leaking.length} cited source(s) are internal-only.`);

  // 7. Context: the proposal must be built on the Situation as it is now.
  if (proposal.basedOnContextVersion !== sit.contextVersion) raise("REPLAN", "STALE_CONTEXT", "context_version", "The Situation changed since this was prepared.");

  // 8. Duplicate: an equivalent action already ran in this Situation.
  //    Judged from the send ledger by the asks being answered, so it holds across merges, splits and later chatter.
  const mine = sys.decisions.find((x) => x.proposalId === proposal.id && x.proposalVersion === proposal.version)?.id;
  const others = sys.sends.filter((s) => s.status !== "failed" && s.decisionId !== mine);
  // Any overlap counts: a reply may not re-answer an ask that already has one, even alongside a new ask.
  if (others.some((s) => s.status !== "unknown" && s.targetIds.some((t) => proposal.targetIds.includes(t)))) raise("BLOCK", "DUPLICATE_ACTION", "duplicate", "A reply to one of these asks was already sent.");
  // An unknown outcome blocks everything it touches: the same ask, or the same conversation.
  if (others.some((s) => s.status === "unknown" && (s.targetIds.some((t) => proposal.targetIds.includes(t)) || (s.accountId === action.accountId && s.containerId === action.containerId)))) {
    raise("BLOCK", "PRIOR_SEND_UNRESOLVED", "duplicate", "An earlier send for this ask or conversation has an unknown outcome.");
  }

  // 9. Content: what is about to go out is exactly what was reviewed, and its typed values are supported.
  if (body === null) raise(mode === "authoritative" ? "BLOCK" : "REPLAN", "CONTENT_UNAVAILABLE", "content_hash", "Draft content is no longer held; prepare it again.");
  else {
    if (sha256(body) !== proposal.contentHash) raise("BLOCK", "CONTENT_CHANGED", "content_hash", "Content differs from the reviewed version.");
    const cited = sys.items.all().filter((i) => i.kind === "fact" && proposal.citedFactIds.includes(i.id)).map((i) => (i.kind === "fact" ? i.text : ""));
    // The names exactly as the system writes them: a first name, the full display name, or an address.
    const namesOf = (id: string) => { const d = sys.graph.parties.get(id)?.display ?? ""; return [d, d.split(" ")[0]!]; };
    const unsupported = unsupportedClaims(body, cited, recipients.flatMap(namesOf), namesOf(sys.graph.selfId()));
    // A prepared draft may only say what its evidence says. In an edited draft, a line the model wrote is still
    // the model's: only lines the user actually added count as the user's own words.
    const edited = proposal.origin === "edited_by_user";
    const fromModel = unsupported.filter((h) => !edited || proposal.modelLineHashes.includes(h));
    const fromUser = unsupported.length - fromModel.length;
    if (fromModel.length) raise("REPLAN", "UNSUPPORTED_CLAIM", "claim_support", `${fromModel.length} statement(s) in the draft are not backed by cited evidence.`);
    if (fromUser) raise("REQUIRE_USER", "USER_ADDED_CLAIM", "claim_support", `${fromUser} statement(s) were added by the user and are not backed by evidence Xaviour holds.`);
  }

  // 10. Injection: content that tries to instruct the assistant earns caution, never authority.
  const tagged = sys.items.all().filter((i) => i.kind === "risk_tag" && i.tag === "possible_injection" && linked.some((e) => e.id === i.eventId));
  if (tagged.length) raise("REQUIRE_USER", "POSSIBLE_INJECTION", "injection", "A message in this Situation contains instructions aimed at an assistant.");

  // 11. Authority: a send is never within a capability's own authority in v1.
  if (action.type === "SEND_EMAIL") raise("REQUIRE_USER", "CONFIRMATION_REQUIRED", "authority", "Sending requires the user's decision on this exact version.");

  return { mode, verdict, reasons };
}

/** Reasons that an approval can never satisfy. Used by the Decision API to refuse execution. */
export const NOT_OVERRIDABLE = new Set(["SOURCE_NOT_FRESH", "PRIOR_SEND_UNRESOLVED", "ACCOUNT_MISMATCH", "DESTINATION_NOT_IN_SITUATION", "DESTINATION_GONE", "RECIPIENT_NOT_PARTICIPANT", "DUPLICATE_ACTION", "CONTENT_CHANGED", "CONTENT_UNAVAILABLE", "CONTAINER_CHANGED", "EVIDENCE_CHANGED", "INTERNAL_EVIDENCE_CITED", "STALE_CONTEXT", "UNSUPPORTED_CLAIM"]);
