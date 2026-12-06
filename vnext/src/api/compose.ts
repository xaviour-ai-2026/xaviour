/**
 * New email, shaped by Xaviour from what the user writes naturally. The model receives the user's words and nothing
 * from the mailbox; it returns a subject and a body for the user to review. Nothing is stored and nothing is sent: the
 * composer stops at the review state (sends stay behind their own gate), and the same safety rules as prepared
 * replies apply to the output (no links, no long digit runs, no addresses, no markup, bounded length).
 */
import { sha256 } from "../util.ts";
/** A recipient as the client names it: an opaque party reference (a card's party.ref) or an address the user typed. */
export type RecipientRef = { ref: string } | { address: string };
export interface ComposeRequest { to: string; intent: string; tone?: "warm" | "direct" | "formal"; about?: string; recipients?: RecipientRef[] }
/** The opaque reference a card carries for a person: a per-tenant hash of the party id, never the id or the address. */
export const partyRef = (tenantId: string, partyId: string): string => sha256(`${tenantId}|party|${partyId}`).slice(0, 16);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export interface ComposeDraft { subject: string; body: string }

export const COMPOSE_SYSTEM = `You shape an email for the user from their own words. Reply with ONLY a JSON object: {"subject": string, "body": string}.
Rules: write as the user, in the first person, to "the recipient"; never invent facts, names, dates, amounts, links or commitments the user did not give; keep what they said, make it clear and natural; no greeting placeholders in brackets; no signature block; plain text only; body under 1200 characters.`;

const MAX_SUBJECT = 120, MAX_BODY = 2000, MAX_INTENT = 2000;

/** The user's request, bounded and shaped for the model. The recipient is named only as a role, never by address. */
export function composePrompt(r: ComposeRequest): { system: string; user: string } | null {
  const intent = r.intent.replace(/\s+/g, " ").trim();
  if (!intent || intent.length > MAX_INTENT) return null;
  const tone = r.tone && ["warm", "direct", "formal"].includes(r.tone) ? `Tone: ${r.tone}.` : "";
  const about = r.about ? `This continues: ${r.about.slice(0, 160)}.` : "";
  return { system: COMPOSE_SYSTEM, user: `${tone} ${about}\nWhat the user wants to say to the recipient:\n${intent}`.trim() };
}

/** The model's output, checked field by field; one bad field refuses the whole draft. */
export function parseComposeOutput(raw: string): ComposeDraft | null {
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const subject = typeof o.subject === "string" ? o.subject.replace(/\s+/g, " ").trim() : "";
  const body = typeof o.body === "string" ? o.body.replace(/\r\n/g, "\n").trim() : "";
  if (!subject || subject.length > MAX_SUBJECT || !body || body.length > MAX_BODY) return null;
  const text = `${subject}\n${body}`;
  if (/https?:\/\/|www\.|<[a-z!/]|@/i.test(text) || /\d{6,}/.test(text) || /\+?\d[\d\s().-]{6,}\d/.test(text)) return null;
  if (/\[[^\]]{0,40}\]/.test(text)) return null; // no [placeholders]
  return { subject, body };
}

/** The composer body, bounded: a recipient label (never validated as an address here), the user's words, optional tone and context. */
export function composeRequestOf(body: unknown): ComposeRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  if (typeof p.intent !== "string" || !p.intent.trim() || p.intent.length > MAX_INTENT) return null;
  const to = typeof p.to === "string" ? p.to.trim().slice(0, 200) : "";
  const tone = p.tone === "warm" || p.tone === "direct" || p.tone === "formal" ? p.tone : undefined;
  const about = typeof p.about === "string" ? p.about.trim().slice(0, 160) : undefined;
  let recipients: RecipientRef[] | undefined;
  if (Array.isArray(p.recipients)) {
    recipients = [];
    for (const r of p.recipients.slice(0, 6)) {
      if (typeof r !== "object" || r === null) return null;
      const o = r as Record<string, unknown>;
      if (typeof o.ref === "string" && /^[a-f0-9]{16}$/.test(o.ref)) recipients.push({ ref: o.ref });
      else if (typeof o.address === "string" && o.address.length <= 200 && EMAIL_RE.test(o.address.trim())) recipients.push({ address: o.address.trim().toLowerCase() });
      else return null;
    }
  }
  return recipients ? { to, intent: p.intent.trim(), tone, about, recipients } : { to, intent: p.intent.trim(), tone, about };
}
