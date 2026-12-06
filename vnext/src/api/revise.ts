/**
 * "Tell Xaviour what to change": a prepared reply (or the user's edit of it) revised by the strong model from the
 * user's instruction. Like the composer, the model receives only the draft text and the instruction, never the
 * mailbox; the recipient's and the user's names are replaced by roles before it sees the text and put back after. The
 * same output rules as prepared replies and the composer apply (no links, addresses, markup, long digit runs or
 * [placeholders], bounded length). Nothing is stored or sent: the client shows the revision for the user to accept,
 * and an accepted revision is submitted through the existing edit decision (new proposal version, new content hash,
 * Guardian check) before any approval can send it.
 */
export interface ReviseRequest { body: string; instruction: string }
const MAX_BODY = 2000, MAX_INSTRUCTION = 400;

export const REVISE_SYSTEM = `You revise a short plain-text email reply that the user is about to send. Apply ONLY the user's instruction to the draft.
Keep every fact, date, amount, commitment and meaning that is in the draft; never add facts, names, dates, amounts, links, promises or commitments that are not already in it.
People appear as RECIPIENT and SENDER: keep those words exactly where a name belongs. Plain text only, no markdown, no [placeholders], body under 1200 characters.
Reply with ONLY a JSON object: {"body": string}.`;

/** The client's request, bounded. Null when either part is missing or too long. */
export function reviseRequestOf(raw: unknown): ReviseRequest | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const body = typeof p.body === "string" ? p.body.replace(/\r\n/g, "\n").trim() : "";
  const instruction = typeof p.instruction === "string" ? p.instruction.replace(/\s+/g, " ").trim() : "";
  if (!body || body.length > MAX_BODY || !instruction || instruction.length > MAX_INSTRUCTION) return null;
  return { body, instruction };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** How a name appears in a draft: the full display and its first word when that looks like a given name ("Laura").
 *  Never the other words: "of" in "Bank of Ireland" must not be masked inside ordinary text. */
function nameForms(display: string | undefined): string[] {
  const d = String(display ?? "").replace(/<[^>]*>|\S+@\S+/g, "").trim();
  if (!d) return [];
  const first = d.split(/[\s,.]+/)[0] ?? "";
  return [...new Set([d, /^\p{Lu}\p{L}{2,}$/u.test(first) ? first : ""].filter(Boolean))].sort((a, b) => b.length - a.length);
}
/** Names → roles before the model, roles → the names as first written after. Case-insensitive, whole words only. */
export function pseudonymize(text: string, names: { recipient?: string; self?: string }): { text: string; restore: (s: string) => string } {
  let out = text;
  const back: Array<[string, string]> = [];
  for (const [role, display] of [["RECIPIENT", names.recipient], ["SENDER", names.self]] as const) {
    const forms = nameForms(display), re = (f: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(f)}(?![\\p{L}\\p{N}])`, "gu");
    if (!forms.length) continue;                               // no name to hide: the role never enters the text, nothing to restore
    // The form the draft uses first (usually the greeting's first name) is the one put back.
    let first: { at: number; text: string } | null = null;
    for (const f of forms) for (const m of text.matchAll(re(f))) if (!first || m.index! < first.at) first = { at: m.index!, text: m[0] };
    for (const f of forms) out = out.replace(re(f), role);
    // Restored as the short (first-name) form the draft used, or the display's first word when the draft never named them.
    back.push([role, first?.text ?? forms[forms.length - 1]!]);
  }
  return { text: out, restore: (s) => back.reduce((t, [role, name]) => t.replace(new RegExp(`\\b${role}\\b`, "g"), name), s) };
}

const CLOSINGS = /^(best|thanks|thank you|cheers|regards|kind regards|warm regards|best regards|many thanks|sincerely|talk soon)$/i;
/** The sign-off name a draft ends with ("Best,\nAlexander" → "Alexander"), or undefined: a short, name-only last line. */
export function signOffName(body: string): string | undefined {
  const last = body.trim().split("\n").pop()?.trim() ?? "";
  // Capitalised words only ("Sam Patel"), so a closing like "Talk soon" or "Thanks!" is never taken for a name.
  return /^\p{Lu}[\p{L}'’.-]*(?: \p{Lu}[\p{L}'’.-]*){0,2}$/u.test(last) && last.length <= 40 && !CLOSINGS.test(last) ? last : undefined;
}

/** The prompt for one revision. */
export function revisePrompt(r: ReviseRequest): { system: string; user: string } {
  return { system: REVISE_SYSTEM, user: `Instruction: ${r.instruction}\n\nDraft:\n${r.body}` };
}

const FACT_WORDS = /\d+|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|billion|half|dozen|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|june|july|august|september|october|november|december|tomorrow|tonight|today)\b/g;
/**
 * The model's revision, checked like a prepared reply; null when outside the contract or when nothing changed.
 * `allowedFacts` (the Brief's rewrite route only): a server-chosen instruction whose own facts may appear in the output,
 * so "accept Wednesday 18 November at 11:00 instead" can add that day and time; nothing else new is allowed.
 */
export function parseReviseOutput(raw: string, before: string, allowedFacts = ""): string | null {
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let j: unknown;
  try { j = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const body = typeof (j as Record<string, unknown>).body === "string" ? ((j as Record<string, unknown>).body as string).replace(/\r\n/g, "\n").trim() : "";
  if (!body || body.length > 1200 || body === before.trim()) return null;
  if (/https?:\/\/|www\.|<[a-z!/]|@/i.test(body) || /\d{6,}/.test(body) || /\+?\d[\d\s().-]{6,}\d/.test(body)) return null;
  if (/\[[^\]]{0,40}\]/.test(body) || /PERSON_\d+/.test(body)) return null;
  // Each role only if the draft had it: a SENDER with no name to restore would come back as a bare placeholder.
  if (["RECIPIENT", "SENDER"].some((r) => new RegExp(`\\b${r}\\b`).test(body) && !new RegExp(`\\b${r}\\b`).test(before))) return null;
  if (/\b[a-z0-9-]{2,}\.(?:[a-z]{2,}\.)*[a-z]{2,}\b/i.test(body.replace(/\b(?:e\.g|i\.e)\./gi, ""))) return null;   // a bare domain is a link
  // A figure, date or amount the draft did not contain is invented: digits, number words, weekdays and months.
  const had = new Set((`${before}\n${allowedFacts}`.toLowerCase().match(FACT_WORDS) ?? []));
  if ((body.toLowerCase().match(FACT_WORDS) ?? []).some((n) => !had.has(n))) return null;
  return body;
}
