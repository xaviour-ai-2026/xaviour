/**
 * Brief page (owner's asks, 16 Nov 2026): what People and Waiting show beyond the reply-time numbers.
 *   withThreads   each person in People gets the conversations Xaviour holds with them (open first, then recent), so a
 *                 row can open them; and the opaque reference of a known person, so a Waiting card can find its pace.
 *                 Release 100: and a readable `name` (the From name senderNames already learned, else one made from the
 *                 address alone: never a model's words, never Gmail read for it).
 *   followUpOf    "Draft follow-up" on a Waiting card: a fixed, template-only note to the person the card waits on (or,
 *                 for an organisation, the address that last wrote, unless it cannot receive replies),
 *                 prepared as a Gmail DRAFT through the existing composer (composeSend.ts). Nothing is ever sent from here.
 * Titles go through the card's own masking (clientProjection.maskTitle). Pure over the loaded system, for tests.
 */
import { maskTitle, projectSituation } from "../../../../vnext/src/clientProjection.ts";
import { partyRef } from "../../../../vnext/src/api/compose.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import type { PrepareRequest } from "./composeSend";
import { cachedName, cleanName, domainName } from "./briefActions";
import { replyTarget } from "./briefStory";

export interface PersonRow { address: string; replies: number; usualHours: number | null }
export interface PersonThread { situationId: string; title: string; latestAt: string; open: boolean }
const THREADS_PER_PERSON = 6;

/**
 * A name from an address alone, for a People row with no learned name. A person's mailbox reads as their name
 * ("maya.chen@…" → "Maya Chen"); a role mailbox (no-reply, info, support: cleanName refuses those) or an organisation
 * reads as the organisation (domainName). Pure, for tests.
 */
export function nameFromAddress(address: string, organisation = false): string {
  const local = (address.split("@")[0] ?? "").split("+")[0]!.trim(); // "maya+shop@" is Maya's mailbox: the tag is not a name
  if (organisation || !/[a-z]/i.test(local) || !cleanName(local.replace(/[-_.]+/g, " "))) return domainName(address);
  return local.split(/[._-]+/).filter((w) => /[a-z]/i.test(w)).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ") || domainName(address);
}

/** People rows with `ref` (when Xaviour knows the person) and up to six conversations each, open first, newest first. */
export function withThreads(sys: Sys, rows: readonly PersonRow[]): (PersonRow & { name: string; ref: string | null; threads: PersonThread[] })[] {
  const wanted = new Set(rows.map((r) => r.address.toLowerCase()));
  const refOf = new Map<string, string>();
  const partyOf = new Map<string, { kind: "person" | "org"; display: string }>();
  for (const p of sys.graph.parties.values()) for (const id of sys.graph.identitiesOf(p.id)) if (wanted.has(id)) { refOf.set(id, partyRef(sys.session.tenantId, p.id)); partyOf.set(id, { kind: p.kind, display: p.display }); }
  const byAddress = new Map<string, PersonThread[]>();
  for (const sit of sys.store.all(sys.session)) {
    if (sit.state === "merged") continue;
    const events = sys.correlator.eventsOf(sit.id).filter((e) => e.source === "gmail");
    if (!events.length) continue;
    const latestAt = events.map((e) => e.occurredAt).sort().at(-1)!;
    const thread: PersonThread = { situationId: sit.id, title: maskTitle(sit.title), latestAt, open: sit.state !== "resolved" };
    const who = new Set(events.flatMap((e) => [e.meta.author, ...e.meta.participants]).map((a) => a.trim().toLowerCase()));
    for (const a of who) if (wanted.has(a)) (byAddress.get(a) ?? byAddress.set(a, []).get(a)!).push(thread);
  }
  return rows.map((r) => {
    const key = r.address.toLowerCase();
    const threads = (byAddress.get(key) ?? []).sort((a, b) => Number(b.open) - Number(a.open) || b.latestAt.localeCompare(a.latestAt)).slice(0, THREADS_PER_PERSON);
    // Learned From name first; then a known person's own display name (when it is a name, not an address); then the address.
    const p = partyOf.get(key);
    const known = p?.kind === "person" && p.display && !p.display.includes("@") ? p.display : null;
    const name = cachedName(sys.session, key) || known || nameFromAddress(key, p?.kind === "org");
    return { ...r, name, ref: refOf.get(key) ?? null, threads };
  });
}

/**
 * The follow-up draft for a Waiting card that waits on a known person, or why not. The subject is the conversation's
 * own (unmasked: it goes into the owner's own Gmail draft, never onto a screen or a log); the body is a fixed template.
 */
export function followUpOf(sys: Sys, situationId: string): { ok: true; request: PrepareRequest } | { ok: false; reason: "NOT_FOUND" | "NOT_WAITING_ON_A_PERSON" | "NO_REPLY_ADDRESS" } {
  if (!sys.store.has(situationId)) return { ok: false, reason: "NOT_FOUND" };
  const card = projectSituation(sys, sys.session, situationId);
  if (!card) return { ok: false, reason: "NOT_FOUND" };
  if (!card.waiting && card.section !== "Waiting") return { ok: false, reason: "NOT_WAITING_ON_A_PERSON" };
  // "Someone else owns this": the newest sender may be a colleague on copy, not the one to chase (review of PR 19).
  if (!card.waiting?.ref && card.reasonCode === "OWNED_BY_OTHER") return { ok: false, reason: "NOT_WAITING_ON_A_PERSON" };
  // Waiting on an organisation (owner's plan, item H): the follow-up goes to the address that last wrote, unless it
  // cannot receive replies (no-reply, notifications); the page then says so and points to their own site.
  const recipients = card.waiting?.ref ? [{ ref: card.waiting.ref }] : (() => { const t = replyTarget(sys, situationId); return t ? [{ address: t.author }] : null; })();
  if (!recipients) return { ok: false, reason: "NO_REPLY_ADDRESS" };
  const latest = sys.correlator.eventsOf(situationId).filter((e) => e.source === "gmail").sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
  const subject = (latest?.meta.title || "our last message").replace(/\s+/g, " ").trim().replace(/^((re|fwd?):\s*)+/i, "");
  const on = card.waiting?.on ?? "";
  const first = !card.waiting?.ref || on.includes("@") ? "" : on.split(/\s+/)[0] ?? "";
  const body = `Hi${first ? ` ${first}` : ""},\n\nJust following up on my earlier message. Is there any news on this?\n\nThanks`;
  return { ok: true, request: { recipients, subject: `Re: ${subject}`.slice(0, 120), body } };
}
