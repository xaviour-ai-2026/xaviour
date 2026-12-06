/**
 * Verified-state compiler (Phase 3A-VS, OFFLINE experiment only; nothing in the slice imports this).
 * Arm B of the A/B: the same body evidence as Arm A, compiled into entities and facts with a lifecycle, then handed to
 * the SAME Xaviour rules through the EvidenceReader interface. The compiler supplies state; it decides nothing.
 * It owns: fact state (CANDIDATE / CONFIRMED / SUPERSEDED / CONFLICTED), supersession, conflicts, conservative
 * entities, provenance (up to three source events), current-state pruning, bounded relationship traversal.
 * It must not own, and has no access path to: Situations, attention, CLEAR, asks, commitments, trust, disclosure,
 * the Guardian, approvals or execution.
 * Rules, from the research (Theses 4–9) translated to email:
 *  - trusted = a claim CONFIRMED at extraction (both readers agree, the sender owns the subject). Untrusted claims
 *    never confirm and never supersede, however many there are.
 *  - entities join only on a hard key: two bodies of the same sending organisation that each name ONE reference, the
 *    same one ("same_payment_reference"; the references themselves are never stored). Another organisation is a veto.
 *    A reference merely mentioned by both ("same_reference") or a shared amount ("same_amount") relates entities for
 *    traversal; it never merges them (A/B method check: "mentions" is not a hard key).
 *  - single-valued predicates: the newest trusted value is in force; older trusted values are SUPERSEDED; two trusted
 *    values with the same time are CONFLICTED. Candidates newer than the newest trusted stay in force, marked; older
 *    ones are pruned. `deadline` is multi-valued: distinct trusted dates are all in force, never a conflict.
 */
import { orgOfSubject, type EvidenceFact, type EvidenceItem, type EvidencePredicate, type EvidenceReader } from "../evidence.ts";
import type { Sys } from "../system.ts";

export const MAX_HOPS = 3;
export const MAX_ENTITIES = 16;
const MULTI_VALUED = new Set<EvidencePredicate>(["deadline"]);

export interface Entity { id: string; org: string; subjects: string[] }
export interface CompiledState {
  entities: Map<string, Entity>;
  entityOfSubject: Map<string, string>;
  /** Every fact, pruned ones included (status SUPERSEDED), per entity. */
  facts: Map<string, EvidenceFact[]>;
  /** Entity relations for traversal (shared amount within one organisation). Never a merge. */
  relations: Map<string, Set<string>>;
  stats: { claims: number; entities: number; merges: number; relations: number; conflicted: number; superseded: number; candidatesPruned: number };
  /** Subjects merged into one entity, for the false-merge check. */
  mergeLog: { entity: string; subjects: string[]; via: "same_payment_reference" }[];
}

const orgOf = orgOfSubject;

/** Union-find over subject keys, joined only on a hard key within one organisation. */
class Joins {
  private parent = new Map<string, string>();
  find(x: string): string { const p = this.parent.get(x) ?? x; if (p === x) return x; const r = this.find(p); this.parent.set(x, r); return r; }
  union(a: string, b: string): boolean { const ra = this.find(a), rb = this.find(b); if (ra === rb) return false; this.parent.set(rb, ra); return true; }
}

export function compile(sys: Sys): CompiledState {
  const claims: EvidenceItem[] = [...sys.evidence.values()].flat();
  const subjects = [...new Set(claims.map((c) => c.subject))];
  const joins = new Joins();
  const mergeLog: CompiledState["mergeLog"] = [];
  // Hard keys: two read bodies of one organisation that named an identical reference (relation on the read marker).
  const subjectOfEvent = new Map(claims.filter((c) => c.predicate === "read").map((c) => [c.eventId, c.subject]));
  for (const m of claims.filter((c) => c.predicate === "read")) {
    for (const r of m.relations ?? []) {
      const other = subjectOfEvent.get(r.eventId);
      if (r.kind !== "same_payment_reference" || !other || orgOf(other) !== orgOf(m.subject) || !orgOf(other)) continue;
      if (joins.union(m.subject, other)) mergeLog.push({ entity: joins.find(m.subject), subjects: [m.subject, other], via: "same_payment_reference" });
    }
  }
  const entities = new Map<string, Entity>();
  const entityOfSubject = new Map<string, string>();
  for (const s of subjects) {
    const id = `ent:${joins.find(s)}`;
    entityOfSubject.set(s, id);
    const ent = entities.get(id) ?? { id, org: orgOf(s), subjects: [] };
    ent.subjects.push(s);
    entities.set(id, ent);
  }
  // Relations: a shared amount within one organisation (two invoices of the same amount are related, not one).
  const relations = new Map<string, Set<string>>();
  const pairs: [string, string][] = [];
  for (const m of claims.filter((c) => c.predicate === "read")) for (const r of m.relations ?? []) {
    const other = subjectOfEvent.get(r.eventId);
    if ((r.kind === "same_amount" || r.kind === "same_reference") && other && orgOf(other) === orgOf(m.subject)) pairs.push([entityOfSubject.get(m.subject)!, entityOfSubject.get(other)!]);
  }
  let relationCount = 0;
  for (const [a, b] of pairs) if (a !== b) for (const [x, y] of [[a, b], [b, a]] as const) { const set = relations.get(x) ?? new Set(); if (!set.has(y)) { set.add(y); relationCount++; } relations.set(x, set); }

  // Lifecycle per entity and predicate.
  const facts = new Map<string, EvidenceFact[]>();
  const stats = { claims: claims.length, entities: entities.size, merges: mergeLog.length, relations: relationCount / 2, conflicted: 0, superseded: 0, candidatesPruned: 0 };
  const byEntityPredicate = new Map<string, EvidenceItem[]>();
  for (const c of claims) {
    if (c.predicate === "read") continue;
    const k = `${entityOfSubject.get(c.subject)}\u0000${c.predicate}`;
    byEntityPredicate.set(k, [...(byEntityPredicate.get(k) ?? []), c]);
  }
  for (const [k, list] of byEntityPredicate) {
    const [entityId, predicate] = k.split("\u0000") as [string, EvidencePredicate];
    const sorted = [...list].sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    const trusted = sorted.filter((c) => c.claimStatus === "CONFIRMED");
    const out: EvidenceFact[] = [];
    const fact = (c: EvidenceItem, status: EvidenceFact["status"]): EvidenceFact => {
      // Provenance: this claim's event first, then up to two earlier events that said the same thing about the entity.
      const corroborating = sorted.filter((o) => o !== c && o.value === c.value && o.observedAt <= c.observedAt).slice(-2).map((o) => o.eventId);
      return { subject: c.subject, predicate: c.predicate, value: c.value, status, basis: c.basis, readings: c.readings, sourceIds: [c.eventId, ...corroborating].slice(0, 3), eventId: c.eventId, observedAt: c.observedAt, validFrom: c.validFrom };
    };
    const newestTrustedAt = trusted.length ? trusted[trusted.length - 1]!.observedAt : "";
    if (MULTI_VALUED.has(predicate)) {
      const newestPerValue = new Map<string, EvidenceItem>();
      for (const c of trusted) newestPerValue.set(c.value, c);
      for (const c of sorted) {
        if (c.claimStatus === "CONFIRMED") out.push(fact(c, newestPerValue.get(c.value) === c ? "CONFIRMED" : "SUPERSEDED"));
        else if (trusted.some((t) => t.value === c.value)) { out.push(fact(c, "SUPERSEDED")); stats.candidatesPruned++; } // said, then confirmed
        else out.push(fact(c, "CANDIDATE"));
      }
    } else {
      const newestTrusted = trusted.filter((c) => c.observedAt === newestTrustedAt);
      const conflict = new Set(newestTrusted.map((c) => c.value)).size > 1;
      for (const c of sorted) {
        if (c.claimStatus === "CONFIRMED") out.push(fact(c, c.observedAt === newestTrustedAt ? (conflict ? "CONFLICTED" : "CONFIRMED") : "SUPERSEDED"));
        else if (newestTrustedAt && c.observedAt <= newestTrustedAt) { out.push(fact(c, "SUPERSEDED")); stats.candidatesPruned++; }
        else out.push(fact(c, "CANDIDATE"));
      }
      if (conflict) stats.conflicted++;
    }
    stats.superseded += out.filter((f) => f.status === "SUPERSEDED").length;
    facts.set(entityId, [...(facts.get(entityId) ?? []), ...out]);
  }
  return { entities, entityOfSubject, facts, relations, stats, mergeLog };
}

/** Entities a Situation is about (its events' subjects), then in-force relations, bounded in hops and in count. */
export function entitiesFor(state: CompiledState, sys: Sys, situationId: string): string[] {
  const start = [...new Set(sys.correlator.eventsOf(situationId).flatMap((e) => (sys.evidence.get(e.id) ?? []).map((c) => state.entityOfSubject.get(c.subject)!)))].filter(Boolean);
  const seen = new Set(start.slice(0, MAX_ENTITIES)); let frontier = [...seen];
  for (let hop = 0; hop < MAX_HOPS && seen.size < MAX_ENTITIES; hop++) {
    const next: string[] = [];
    for (const id of frontier) for (const r of state.relations.get(id) ?? []) if (!seen.has(r) && seen.size < MAX_ENTITIES) { seen.add(r); next.push(r); }
    frontier = next;
  }
  return [...seen];
}

/**
 * The reader Arm B hands to Xaviour's unchanged rules: in-force facts only (pruned ones are not returned), across
 * every event about the Situation's entities, wherever those events were grouped.
 */
export function compiledStateReader(state: CompiledState): EvidenceReader {
  return {
    name: "verified-state-compiled",
    factsFor(sys, situationId) {
      return entitiesFor(state, sys, situationId).flatMap((id) => (state.facts.get(id) ?? []).filter((f) => f.status !== "SUPERSEDED"));
    },
  };
}
