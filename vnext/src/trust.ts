/**
 * Party graph and trust model (Architecture v1, section 18). Presented in the rail as Circle.
 * partyId is the canonical identity. Raw identities (addresses, chat handles) map onto parties;
 * the relationship class says who that party is to the user, and carries provenance.
 * Cautious defaults: an unknown party is external; evidence of unknown origin is treated as internal.
 * A class claimed by a model is recorded as a suggestion and is never used to loosen anything.
 */
import type { Boundary, OriginClass, Party, Provenance, RelationshipClass, XEvent } from "./types.ts";

export const RELATIONSHIP_CLASSES: RelationshipClass[] = ["self", "my_team", "my_company", "customer", "partner", "vendor", "personal", "automated", "unknown_external"];
import type { Ids } from "./util.ts";

const INTERNAL: RelationshipClass[] = ["self", "my_team", "my_company"];
const TRUSTED: Provenance[] = ["user_confirmed", "deterministic", "seed"];
export const isInternal = (c: RelationshipClass): boolean => INTERNAL.includes(c);

/**
 * Was this message provably sent by the user? Only account-backed evidence counts: the connector saw it in the
 * mailbox's own Sent mail (`message.sent`), or it is the system's own record of a user decision. An address match is
 * not proof (a From header can be forged; web forms send "from" the owner's address), and neither is anything read
 * from the message's own headers: five review passes showed sender-authentication results (DMARC) can be satisfied by
 * a replayed old message, a relay on the user's domain, or parser edge cases. Mail from the user's other mailbox is
 * therefore theirs only once that mailbox is connected and its Sent mail vouches for it.
 * Only a verified message is read as the user's own words or may settle what the user owes; everything else that
 * carries their address is treated like anyone else's mail.
 */
export function verifiedFromSelf(graph: PartyGraph, e: XEvent): boolean {
  if (graph.classOf(graph.resolve(e.meta.author).id) !== "self") return false;
  return e.type === "message.sent" || e.source === "user" || e.source === "executor";
}

/**
 * Machine mail: the sender's party is classed automated, or the intake marked this event as machine mail (a non-human
 * category from an address that is not provably the user's, including one that carries the user's own address).
 * The one definition, used by understanding, grouping and attention alike. Verified mail of the user is never machine mail.
 */
/**
 * Phase 3G: the user's OWN OUTREACH from an address they explicitly confirmed as theirs (identity provenance
 * `user_confirmed`, never the account address and never a model's or a default guess), in outbound shape: the user
 * is the author and NONE of the recipients resolves to the user. That shape cannot be a message sent TO the user
 * (a forgery "from" their address lands in their inbox with their address on it), and the user's confirmation is
 * the authority the brief names. What it may do: direct the asks in it at the recipients (Waiting on them) and keep
 * the ask-omission guard from treating the user's own words as a stranger's request. What it may NOT do: settle an
 * ask (derive.ts keeps verifiedFromSelf), widen disclosure (visibleTo/originClassOf read classes, not authorship),
 * or make the message quiet: an unanswered outreach is followed. A mail the user said they wrote (userContext.authored)
 * counts the same way, per message.
 */
/**
 * Phase 3G hardening (the owner's invariant): a CONFIRMED SECONDARY ADDRESS is candidate self-authorship evidence.
 * It may contribute to owner/direction inference, but BY ITSELF it may never lower attention, move a card into
 * Waiting, mark anything handled, widen disclosure, weaken Guardian, or prove an action occurred. Outbound shape
 * needs independent STRUCTURAL corroboration, listed here so a card can say why. A model's reading ("the user sent
 * this", "likely authored by") is never on this list.
 */
export type OutboundCorroboration = "verified_sent" | "user_confirmed_authorship" | "external_recipient" | "self_not_addressed";
export function outboundCorroboration(graph: PartyGraph, e: XEvent, authored?: Set<string>): OutboundCorroboration[] {
  if (!e.type.startsWith("message.")) return [];
  const out: OutboundCorroboration[] = [];
  if (verifiedFromSelf(graph, e)) out.push("verified_sent");
  if (authored?.has(e.id)) out.push("user_confirmed_authorship");
  const author = e.meta.author.trim().toLowerCase();
  const self = graph.selfId();
  // Security review 3G: "To: user+tag@" is the user's own mailbox, not an outside recipient; the sub-address is stripped
  // for this check only (it is never added as an identity).
  const base = (i: string) => i.trim().toLowerCase().replace(/\+[^@]*@/, "@");
  const isSelf = (i: string) => graph.resolve(i).id === self || graph.resolve(base(i)).id === self;
  const recipients = e.meta.participants.filter((i) => base(i) !== author);
  if (recipients.some((i) => !isSelf(i))) out.push("external_recipient");
  if (recipients.length > 0 && !recipients.some(isSelf)) out.push("self_not_addressed");
  return out;
}
/** Outbound for direction: proven (Sent mail, the user's word), or a confirmed secondary From with BOTH structural corroborations. */
export function confirmedOutboundFromSelf(graph: PartyGraph, e: XEvent, authored?: Set<string>): boolean {
  const c = outboundCorroboration(graph, e, authored);
  if (c.includes("verified_sent") || c.includes("user_confirmed_authorship")) return true;
  const author = e.meta.author.trim().toLowerCase();
  if (graph.resolve(author).id !== graph.selfId() || graph.identityProvenanceOf(author) !== "user_confirmed") return false;
  return c.includes("external_recipient") && c.includes("self_not_addressed");
}

export function isAutomatedEvent(graph: PartyGraph, event: XEvent): boolean {
  if (verifiedFromSelf(graph, event)) return false;
  return event.meta.descriptor?.automated === true || graph.classOf(graph.resolve(event.meta.author).id) === "automated";
}

export class PartyGraph {
  readonly parties = new Map<string, Party>();
  private identities = new Map<string, string>();
  /** How each identity came to belong to its party: the account (deterministic/seed), the user's word, or a default guess. */
  private identityProvenance = new Map<string, Provenance>();
  private relationship = new Map<string, { cls: RelationshipClass; provenance: Provenance }>();
  /** Model-claimed classes: kept for ranking and for asking the user, never for policy. */
  readonly suggestions: { partyId: string; cls: RelationshipClass; provenance: "model" }[] = [];
  private readonly ids: Ids;
  constructor(ids: Ids) { this.ids = ids; }
  /* XAV-71 (release 104): identitiesOf and selfIdentities scanned every known address on every call (~3 s of a
     production rebuild). Their answers are kept until the graph changes: every write below bumps `rev`. */
  private rev = 0;
  private memoRev = -1;
  private memoIds = new Map<string, string[]>();
  private memoSelf: string[] | null = null;
  private memo(): void { if (this.memoRev !== this.rev) { this.memoIds.clear(); this.memoSelf = null; this.memoRev = this.rev; } }
  /**
   * Moves only when the party an ALREADY-KNOWN address resolves to can change: it is re-pointed to another party or an
   * identity is attached. A first-seen address or a class claim never moves it (review of 104: every new automated
   * sender is claimed, which emptied the cache). The correlator keys its per-message "who is on it" on this and on
   * selfId (XAV-71, release 104).
   */
  private stableRev = 0;
  get stableRevision(): number { return this.stableRev; }
  /** How many times this party's class was claimed (XAV-71): one sender's reclassification moves only its own counter. */
  private classRevs = new Map<string, number>();
  classRevision(partyId: string): number { return this.classRevs.get(partyId) ?? 0; }

  add(display: string, kind: "person" | "org", identities: string[], cls: RelationshipClass, provenance: Provenance, orgId?: string): Party {
    const party: Party = { id: this.ids.next("party"), kind, display, orgId };
    this.parties.set(party.id, party);
    identities.forEach((i) => { const k = i.trim().toLowerCase(); if (this.identities.has(k)) this.stableRev++; this.identities.set(k, party.id); this.identityProvenance.set(k, provenance); });
    this.relationship.set(party.id, { cls, provenance });
    this.rev++;
    return party;
  }

  /**
   * Identity to party. Joins only on an exact identity match (case and surrounding space ignored), never on a
   * similar name. Nothing is inferred: another local part, a "+tag" sub-address, another domain or a look-alike
   * domain is a different party until it is confirmed. (A sub-address delivers to the same mailbox, but a From
   * header is not authenticated: a contact form or a stranger can write "sam+form@", and treating that as the user
   * would let it settle what the user owes.)
   */
  resolve(identity: string): Party {
    const key = identity.trim().toLowerCase();
    const known = this.identities.get(key);
    if (known) return this.parties.get(known)!;
    return this.add(identity.trim(), "person", [key], "unknown_external", "default");
  }
  /**
   * Attach a further identity to an existing party. Only trusted provenance may do it (account-backed, seeded or
   * confirmed by the user); a model's or a default guess is refused. An identity that already belongs to another
   * party with trusted provenance is not moved: conflicts are kept apart, never merged silently.
   */
  addIdentity(partyId: string, identity: string, provenance: Provenance): "added" | "exists" | "refused" {
    if (!this.parties.has(partyId) || !TRUSTED.includes(provenance)) return "refused";
    const key = identity.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(key)) return "refused";
    const owner = this.identities.get(key);
    if (owner === partyId) return "exists";
    // Already someone else (even a stranger created by default): never re-pointed here. Confirmed identities are
    // seeded before events are read; the shadow rebuilds its graph on every run, so a later confirmation takes
    // effect on the next replay rather than by rewriting parties that derived items already name.
    if (owner) return "refused";
    this.identities.set(key, partyId);
    this.identityProvenance.set(key, provenance);
    this.rev++; this.stableRev++;
    return "added";
  }
  /** Who vouched for this identity belonging to its party. "default" for an address nobody confirmed. */
  identityProvenanceOf(identity: string): Provenance { return this.identityProvenance.get(identity.trim().toLowerCase()) ?? "default"; }
  isSelf(identity: string): boolean { return this.classOf(this.resolve(identity).id) === "self"; }
  identityOf(partyId: string): string | undefined {
    for (const [identity, id] of this.identities) if (id === partyId) return identity;
    return undefined;
  }
  identitiesOf(partyId: string): string[] {
    this.memo();
    let r = this.memoIds.get(partyId);
    if (!r) { r = [...this.identities].filter(([, id]) => id === partyId).map(([i]) => i); this.memoIds.set(partyId, r); }
    return [...r];   // a copy: callers may change what they get
  }
  /** Every address known to be the user's own: the account addresses and the ones the user confirmed. Empty before any is seeded. */
  selfIdentities(): string[] {
    this.memo();
    this.memoSelf ??= [...this.identities].filter(([, id]) => this.classOf(id) === "self").map(([i]) => i);
    return [...this.memoSelf];
  }

  /** The class policy may rely on. A model's claim never changes it. */
  classOf(partyId: string): RelationshipClass { return this.relationship.get(partyId)?.cls ?? "unknown_external"; }
  provenanceOf(partyId: string): Provenance { return this.relationship.get(partyId)?.provenance ?? "default"; }

  /** Record a class. Only trusted provenance changes what policy sees (monotonic caution). */
  claim(partyId: string, cls: RelationshipClass, provenance: Provenance): "applied" | "suggested" | "rejected" {
    if (!this.parties.has(partyId) || !RELATIONSHIP_CLASSES.includes(cls)) return "rejected";
    if (!TRUSTED.includes(provenance)) {
      this.suggestions.push({ partyId, cls, provenance: "model" });
      return "suggested";
    }
    this.relationship.set(partyId, { cls, provenance });
    this.rev++; this.classRevs.set(partyId, this.classRevision(partyId) + 1);
    return "applied";
  }

  selfId(): string {
    for (const [id, r] of this.relationship) if (r.cls === "self") return id;
    throw new Error("no self party seeded");
  }

  /** The most external class among participants decides the boundary. Unknown counts as external. */
  boundary(partyIds: string[]): Boundary {
    const others = partyIds.filter((p) => this.classOf(p) !== "self");
    if (others.length === 0) return "internal";
    const internal = others.filter((p) => isInternal(this.classOf(p))).length;
    return internal === others.length ? "internal" : internal === 0 ? "external" : "mixed";
  }

  /** Where a piece of evidence came from, judged by who could already see it. */
  originClassOf(event: XEvent): OriginClass {
    if (event.source === "files") return event.meta.audience === "external_ok" ? "shared_external" : event.meta.audience === "internal" ? "internal_only" : "unknown";
    const classes = event.meta.participants.map((i) => this.classOf(this.resolve(i).id));
    return classes.every(isInternal) ? "internal_only" : "shared_external";
  }

  /** Did this message reach that party, or someone in their organisation? */
  reached(event: XEvent, partyId: string): boolean {
    const org = this.parties.get(partyId)?.orgId;
    return event.meta.participants.map((i) => this.resolve(i).id).some((p) => p === partyId || (org !== undefined && this.parties.get(p)?.orgId === org));
  }

  /**
   * May this recipient be shown this piece of evidence? Decided per recipient, not per class: something
   * one outside party saw is not thereby shareable with every outside party. An external recipient may
   * see a file marked for external use, or a message they (or their organisation) took part in.
   */
  visibleTo(event: XEvent, recipientId: string): boolean {
    if (isInternal(this.classOf(recipientId))) return true;
    if (event.source === "files") return event.meta.audience === "external_ok";
    const org = this.parties.get(recipientId)?.orgId;
    return event.meta.participants.map((i) => this.resolve(i).id).some((p) => p === recipientId || (org !== undefined && this.parties.get(p)?.orgId === org));
  }
}
