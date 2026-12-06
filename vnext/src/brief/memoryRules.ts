/**
 * Memory rules for the Brief: "Not relevant" that sticks (Brief wiring, phase 2, 16 Nov 2026).
 * Why: every test of the new reading showed the same thing. When it shows something the owner did not want, the
 * reading was accurate and the owner simply does not care about that stream (a bank he ignores, a subscription he is
 * letting lapse). No prompt can know that. A rule the owner agreed to can.
 * How: ordinary code, after the reading, never inside the prompt. A rule is a sender's domain plus a closed "kind of
 * thing" (or "any"). A matching item that would have been shown is moved to "worth knowing": it is still listed
 * under "quietly noted", never deleted and never called noise, so a rule can hide nothing completely.
 * Safety floor (owner's decision, 16 Nov 2026): a rule never moves a high-stakes item that is EITHER a security alert
 * OR says ignoring it has a financial or legal consequence. That keeps account takeovers and tax, legal and government
 * notices visible whatever the owner said earlier, without changing the frozen prompt (both are existing closed codes).
 * Measured on the scored sets: "every high-stakes item" would have blocked 8 of the 13 unwanted items rules exist to
 * remove (the bank and billing streams); this floor blocks 3 of 13 (failed payments with a stated financial consequence).
 * Pure functions, no storage, no model, no network. Rules are created only by an explicit action of the owner.
 */
export interface MemoryRule { id: string; senderDomain: string; kind: string }
export interface ReadingForMemory { tier: string; kind_of_thing: string; stakes: string; consequence_if_ignored: string }
export interface MemoryOutcome { tier: string; ruleId?: string; heldByFloor?: boolean }

const SHOWN = new Set(["needs_owner", "check"]);
/** Mailbox providers: a rule on one of these domains would silence every person who uses it, so none is ever offered. */
const PERSONAL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com"]);
/** Country suffixes that take one more label ("example.com.mx", "bbc.co.uk"). A short closed list is enough for matching senders. */
const TWO_PART = /\.(com|co|org|net|gov|ac|edu)\.[a-z]{2}$/;

/** Release 114: the plain address from an address or a "Name <address>" string, lower case; "" when there is none. */
export function addressOf(author: string): string {
  const m = /([^\s<>"']+@[a-z0-9.-]+\.[a-z]{2,})\s*>?\s*$/i.exec(author.trim());
  return m?.[1]?.toLowerCase() ?? "";
}
/** Release 114: is this author one of the people the owner said should never wait? */
export const isVip = (vip: ReadonlySet<string> | undefined, author: string): boolean => Boolean(vip?.size) && vip!.has(addressOf(author));

/** The organisation's domain from an address or a "Name <address>" string, lower case; "" when there is none. */
export function senderDomainOf(author: string): string {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})\s*>?\s*$/i.exec(author.trim());
  const host = m?.[1]?.toLowerCase();
  if (!host) return "";
  return host.split(".").filter(Boolean).slice(TWO_PART.test(host) ? -3 : -2).join(".");
}

/** The floor: what no rule may move. */
export function floorHolds(r: ReadingForMemory): boolean {
  return r.stakes === "high" && (r.kind_of_thing === "security_alert" || r.consequence_if_ignored === "financial_or_legal");
}

/** Apply the owner's rules to one reading. Only an item that would be shown can change, and only downwards to "worth knowing". */
export function applyMemory(r: ReadingForMemory, senderDomain: string, rules: readonly MemoryRule[]): MemoryOutcome {
  if (!SHOWN.has(r.tier) || !senderDomain) return { tier: r.tier };
  const rule = rules.find((x) => x.senderDomain === senderDomain && (x.kind === "any" || x.kind === r.kind_of_thing));
  if (!rule) return { tier: r.tier };
  if (floorHolds(r)) return { tier: r.tier, ruleId: rule.id, heldByFloor: true };
  return { tier: "worth_knowing", ruleId: rule.id };
}

/**
 * What "Not relevant" may offer to remember for this item: the sender plus this kind of thing. Null when nothing
 * should be offered: a personal mailbox provider, no sender, or an item the floor protects.
 */
export function proposeRule(r: ReadingForMemory, senderDomain: string): { senderDomain: string; kind: string } | null {
  if (!senderDomain || PERSONAL.has(senderDomain) || floorHolds(r)) return null;
  return { senderDomain, kind: r.kind_of_thing };
}
