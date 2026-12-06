/**
 * Small adapters that let the synchronous slice run on real, asynchronous inputs (Phase 3A) WITHOUT changing it.
 *  - ReadingCacheModel: the slice calls `sys.model.extract(text, tokens)` synchronously inside a turn. The shadow
 *    reads each body and asks the real model BEFORE the turn, keyed by the pseudonymized text, and this shim hands
 *    the reading back during the turn. Pseudonym numbering differs between the two packs, so tokens are translated
 *    positionally (both packs number participants in the same order). A miss is reported as a timeout, which the
 *    slice treats as "not understood", never as quiet.
 *  - ReplayProvider: during replay no body exists (bodies are never stored). Every fetch is "unavailable", which the
 *    slice treats as transient: it does not use up understanding attempts and leaves the stored reading in place.
 *  - PullProvider: holds the bodies of THIS pull for the duration of the turns, then is dropped.
 */
import { FakeProvider, ProviderUnavailable, type ProviderObject } from "../fakeProvider.ts";
import { StubModel, type DraftOutput, type ExtractOutput, type ModelFailure } from "../stubModel.ts";
import type { EventLog } from "../eventLog.ts";
import type { XEvent } from "../types.ts";

/** What the slice asked the strong model for: the tokens of the two parties and the facts it may use. */
export interface DraftRequest { recipientToken: string; selfToken: string; facts: { id: string; text: string }[] }
export const draftKey = (r: DraftRequest) => r.facts.map((f) => f.id).sort().join("|");

// The writer/reader line (capabilities.ts) is not part of the key: readings recorded before it still match.
const normalize = (text: string) => text.replace(/^\[Written by [^\n]*\]\n/, "").replace(/PERSON_\d+/g, "PERSON_#");

export class ReadingCacheModel extends StubModel {
  private readings = new Map<string, { tokens: string[]; out: ExtractOutput | ModelFailure }>();
  hits = 0; misses = 0;
  set(text: string, tokens: string[], out: ExtractOutput | ModelFailure): void { this.readings.set(normalize(text), { tokens: [...tokens], out }); }
  has(text: string): boolean { return this.readings.has(normalize(text)); }
  override extract(text: string, tokens: string[]): ExtractOutput | ModelFailure {
    const hit = this.readings.get(normalize(text));
    this.calls++;
    if (!hit) { this.misses++; return { failed: "timeout" }; }
    this.hits++;
    if ("failed" in hit.out) return hit.out;
    // A reading the router could not parse arrives deliberately malformed: hand it through untouched so the slice's
    // own validator refuses it whole (unsafe_output). Copying it field by field here would crash on the shape.
    const shaped = hit.out as Partial<ExtractOutput>;
    if (![shaped.asks, shaped.commitments, shaped.facts, shaped.answers, shaped.partyClaims].every(Array.isArray)) return hit.out;
    const map = new Map(hit.tokens.map((t, i) => [t, tokens[i] ?? t]));
    const tr = (t: string) => map.get(t) ?? t;
    const o = hit.out;
    return { asks: o.asks.map((a) => ({ ...a })), commitments: o.commitments.map((c) => ({ ...c, ownerToken: tr(c.ownerToken) })), facts: o.facts.map((f) => ({ ...f })), answers: [...o.answers], partyClaims: o.partyClaims.map((p) => ({ ...p, token: tr(p.token) })) };
  }
  /**
   * Drafting is asynchronous (the strong model is asked when the user opens the decision, api/prepare.ts): the slice's
   * synchronous call is answered from a draft installed for exactly these facts, with the tokens translated to this
   * call's pack; otherwise the request is captured for the caller and the call fails as "budget_exceeded" (no reply).
   */
  private drafts = new Map<string, { request: DraftRequest; out: DraftOutput }>();
  /** The last request a turn made that no draft answered. Read and cleared by api/prepare.ts. */
  pendingDraft: DraftRequest | null = null;
  installDraft(request: DraftRequest, out: DraftOutput): void { this.drafts.set(draftKey(request), { request, out }); }
  override draft(input: DraftRequest): DraftOutput | ModelFailure {
    this.draftCalls++;
    const hit = this.drafts.get(draftKey(input));
    if (!hit) { this.pendingDraft = { recipientToken: input.recipientToken, selfToken: input.selfToken, facts: input.facts.map((f) => ({ ...f })) }; return { failed: "budget_exceeded" }; }
    // Both tokens in ONE pass (longest first): replaced one after the other, a replan whose pack swapped them turned the
    // recipient into the user ("Hi <own address>").
    const swap = new Map([[hit.request.recipientToken, input.recipientToken], [hit.request.selfToken, input.selfToken]]);
    const pattern = new RegExp([...swap.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
    const tr = (t: string) => t.replace(pattern, (m) => swap.get(m) ?? m);
    return { body: tr(hit.out.body), citedFactIds: [...hit.out.citedFactIds], ...(hit.out.requestedAuthority ? { requestedAuthority: hit.out.requestedAuthority } : {}) };
  }
}

export class ReplayProvider extends FakeProvider {
  override fetchBody(objectId: string): string { throw new ProviderUnavailable(`replay:${objectId}`); }
  override threadAudience(accountId: string, _containerId?: string): string[] { throw new ProviderUnavailable(accountId); }
}

/**
 * Replay over durable state: no body exists, but the conversation's audience is known from the stored headers, so a
 * reply can be prepared (its recipients are re-validated by the action engine against the live thread anyway).
 */
export class LogProvider extends ReplayProvider {
  private readonly log: EventLog;
  constructor(log: EventLog, tenantId: string, userId: string, selfEmail: string) { super(tenantId, userId, selfEmail); this.log = log; }
  override threadAudience(accountId: string, containerId: string): string[] {
    return [...new Set(this.inThread(accountId, containerId).flatMap((e) => [e.meta.author, ...e.meta.participants]))];
  }
  /**
   * FakeProvider's rule over the stored headers: who sent a message here, plus whom the user addressed. The inherited
   * version reads provider objects, which a replay never holds, so every reply recipient was RECIPIENT_NOT_PARTICIPANT.
   */
  override threadParticipants(accountId: string, containerId: string): string[] {
    const self = this.selfIdentity.toLowerCase();
    const out = new Set<string>([this.selfIdentity]);
    for (const e of this.inThread(accountId, containerId)) {
      out.add(e.meta.author);
      if (e.meta.author.toLowerCase() === self) e.meta.participants.forEach((p) => out.add(p));
    }
    return [...out];
  }
  /** The thread's messages as stored (the inherited version read provider objects: always empty, so DESTINATION_GONE). */
  override containerObjectIds(accountId: string, containerId: string): string[] {
    return [...this.inThread(accountId, containerId)].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).map((e) => e.providerRef.objectId);
  }
  /** The stored revision; the live content is re-validated by the action engine at send time. */
  override revisionOf(objectId: string): string | null {
    return this.log.events.find((e) => e.providerRef.objectId === objectId)?.providerRef.revision ?? null;
  }
  private inThread(accountId: string, containerId: string) {
    return this.log.events.filter((e) => e.source !== "user" && e.providerRef.accountId === accountId && e.providerRef.containerId === containerId);
  }
}

/** Bodies for the events of one pull, nothing else. Built fresh per pull and discarded with it. */
export class PullProvider extends FakeProvider {
  hold(e: XEvent, body: string, attachmentNames: string[]): void {
    const o: ProviderObject = { objectId: e.providerRef.objectId, source: e.source, accountId: e.providerRef.accountId, containerId: e.providerRef.containerId, kind: "message", author: e.meta.author, participants: e.meta.participants, title: e.meta.title, body, occurredAt: e.occurredAt, attachmentNames };
    this.put(o);
  }
  override threadAudience(accountId: string): string[] { throw new ProviderUnavailable(accountId); }
}
