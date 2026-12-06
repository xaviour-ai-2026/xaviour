/**
 * Fake provider: the synthetic mailbox, chat, calendar and file store.
 * It is the ONLY place a body exists. Everything else reaches content through fetchBody, just in
 * time, and drops it. It also plays the connector: toEvent translates an object into a
 * provider-neutral event with no body. Failure switches let tests simulate outages and lost sends.
 * Nothing here talks to a real service.
 */
import type { IncomingEvent, Source } from "./types.ts";
import { sha256 } from "./util.ts";

export interface ProviderObject {
  objectId: string; source: Source; accountId: string; containerId: string;
  kind: "message" | "chat_message" | "calendar_event" | "file";
  author: string; participants: string[]; title: string; body: string; occurredAt: string;
  replyTo?: string; links?: string[]; attachmentNames?: string[]; startsAt?: string;
  audience?: "internal" | "external_ok"; executionRef?: string;
}
export class ProviderUnavailable extends Error {
  constructor(accountId: string) { super(`provider account ${accountId} unavailable`); this.name = "ProviderUnavailable"; }
}

const TOKEN_RE = /\b[A-Z]{2,5}-\d{3,6}\b/g;

export class FakeProvider {
  private objects = new Map<string, ProviderObject>();
  private drafts = new Map<string, { containerId: string; accountId: string; to: string[]; body: string; revision: string }>();
  private emitted = new Set<string>();
  private seq = 0;
  /** Accounts that currently fail every call (outage or revoked access). */
  readonly down = new Set<string>();
  /** Test switches for the send path. */
  failSend: "none" | "after_start_unknown" = "none";
  hideSentOnReadback = false;
  readonly calls = { bodyReads: 0, drafts: 0, sends: 0, readbacks: 0 };

  private readonly tenantId: string;
  private readonly userId: string;
  readonly selfIdentity: string;
  constructor(tenantId: string, userId: string, selfIdentity: string) { this.tenantId = tenantId; this.userId = userId; this.selfIdentity = selfIdentity; }

  put(o: ProviderObject): ProviderObject { this.objects.set(o.objectId, o); return o; }
  private guard(accountId: string): void { if (this.down.has(accountId)) throw new ProviderUnavailable(accountId); }

  /** Connector translation: metadata only. Reference tokens come from the title, never from the body. */
  toEvent(objectId: string): IncomingEvent {
    const o = this.objects.get(objectId);
    if (!o) throw new Error(`no provider object ${objectId}`);
    this.emitted.add(objectId);
    const sentByUser = o.author.toLowerCase() === this.selfIdentity.toLowerCase();
    return {
      tenantId: this.tenantId, userId: this.userId, source: o.source,
      type: o.kind === "calendar_event" ? "calendar.created" : o.kind === "file" ? "file.referenced" : sentByUser ? "message.sent" : "message.received",
      providerRef: { connector: o.source, accountId: o.accountId, objectId: o.objectId, containerId: o.containerId, revision: sha256(o.title + o.body).slice(0, 12) },
      occurredAt: o.occurredAt,
      meta: {
        author: o.author, participants: o.participants, title: o.title, replyTo: o.replyTo,
        tokens: [...new Set(o.title.match(TOKEN_RE) ?? [])], links: o.links ?? [], attachmentNames: o.attachmentNames ?? [],
        startsAt: o.startsAt, audience: o.audience, executionRef: o.executionRef,
      },
    };
  }

  /** Just-in-time content read. The caller must not store what it gets back. */
  fetchBody(objectId: string): string {
    const o = this.objects.get(objectId);
    if (!o) throw new Error(`no provider object ${objectId}`);
    this.guard(o.accountId);
    this.calls.bodyReads++;
    return o.body;
  }

  /** Fresh read of one object's revision, so a check can tell whether cited evidence changed. */
  revisionOf(objectId: string): string | null {
    const o = this.objects.get(objectId);
    if (!o) return null;
    this.guard(o.accountId);
    return sha256(o.title + o.body).slice(0, 12);
  }

  /** Fresh read of a container's object ids, used by the authoritative Guardian check. */
  containerObjectIds(accountId: string, containerId: string): string[] {
    this.guard(accountId);
    return [...this.objects.values()].filter((o) => o.containerId === containerId).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).map((o) => o.objectId);
  }

  /**
   * Who may be addressed in this container: people who sent a message in it, and people the user
   * themselves addressed. Recipient lists written by other senders do not count.
   */
  threadParticipants(accountId: string, containerId: string): string[] {
    this.guard(accountId);
    const out = new Set<string>([this.selfIdentity]);
    for (const o of this.objects.values()) {
      if (o.containerId !== containerId) continue;
      out.add(o.author);
      if (o.author.toLowerCase() === this.selfIdentity.toLowerCase()) o.participants.forEach((p) => out.add(p));
    }
    return [...out];
  }

  /** Everyone who is on any message of the conversation: who a threaded reply could later be seen by. */
  threadAudience(accountId: string, containerId: string): string[] {
    this.guard(accountId);
    return [...new Set([...this.objects.values()].filter((o) => o.containerId === containerId).flatMap((o) => [o.author, ...o.participants]))];
  }

  createDraft(accountId: string, containerId: string, to: string[], body: string): { draftId: string; revision: string } {
    this.guard(accountId);
    this.calls.drafts++;
    const draftId = `draft-${++this.seq}`;
    const revision = sha256(body).slice(0, 12);
    this.drafts.set(draftId, { containerId, accountId, to, body, revision });
    return { draftId, revision };
  }

  /** Sends an existing draft at the revision the user reviewed. A changed draft is refused. */
  sendDraft(draftId: string, revision: string, executionRef: string, occurredAt: string, onMutationStart: () => void): { messageId: string } {
    const d = this.drafts.get(draftId);
    if (!d) throw new Error("draft not found");
    this.guard(d.accountId);
    if (d.revision !== revision) throw new Error("draft changed since review");
    onMutationStart();
    this.calls.sends++;
    if (this.failSend === "after_start_unknown") throw new Error("connection lost after the send started");
    const messageId = `sent-${++this.seq}`;
    const first = [...this.objects.values()].find((o) => o.containerId === d.containerId);
    this.put({
      objectId: messageId, source: "gmail", accountId: d.accountId, containerId: d.containerId, kind: "message",
      author: this.selfIdentity, participants: [this.selfIdentity, ...d.to], title: first ? `Re: ${first.title.replace(/^Re: /, "")}` : "Re:",
      body: d.body, occurredAt, executionRef,
    });
    this.drafts.delete(draftId);
    return { messageId };
  }

  /** Writeback verification: is the message really in the container? */
  findMessage(accountId: string, containerId: string, messageId: string): boolean {
    this.guard(accountId);
    this.calls.readbacks++;
    if (this.hideSentOnReadback) return false;
    const o = this.objects.get(messageId);
    return Boolean(o && o.containerId === containerId);
  }

  /** Objects the connector has not reported yet (new arrivals, and the echo of our own send). */
  unreported(): string[] {
    return [...this.objects.values()].filter((o) => !this.emitted.has(o.objectId) && !this.down.has(o.accountId))
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).map((o) => o.objectId);
  }
  allBodies(): string[] { return [...this.objects.values()].map((o) => o.body); }
}
