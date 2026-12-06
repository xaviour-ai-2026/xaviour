/**
 * Pseudonymizer — the privacy boundary in front of AIProvider.
 * Every message is stripped of direct PII BEFORE classification:
 *  - email addresses → PERSON_n / their display names → the same token
 *  - human names found in greetings / sign-offs ("Hi Alexander,", "Regards,
 *    Amy") → PERSON_n too, even when the sender header is an organisation
 *    (XAV-9, 2026-08-19) — this is where the user's own sign-off name and
 *    the counterpart's first name used to leak
 *  - long digit runs (OTP codes, card fragments, phone numbers) → [NUM]
 * The mapping lives only in this process; after classification the pipeline
 * re-identifies tokens so the UI shows real names. A future Bedrock-backed
 * AIProvider plugs in behind this boundary unchanged.
 */
import type { NormalizedMessage, PseudonymizedMessage } from "../types";

/** Greeting / sign-off words that are NOT names ("Hi Team,", "Dear Customer"). */
const NOT_A_NAME = new Set(["team", "all", "there", "sir", "madam", "customer", "support", "everyone", "folks", "guys", "friend", "friends", "colleague", "colleagues", "member", "members", "valued", "user", "client", "resident", "tenant", "patient", "applicant", "both", "again", "the", "and", "you", "your", "regards", "thanks", "thank", "best", "kind", "cheers", "sincerely", "warm", "many", "volunteer", "volunteers", "subscriber", "reader", "student", "parent", "guest", "visitor", "donor", "supporter", "neighbour", "neighbor", "participant", "attendee", "traveller", "traveler", "passenger", "driver", "owner", "holder", "partner", "shopper", "buyer", "seller", "host", "fan", "community", "centre", "center", "office", "department", "service", "services", "staff", "hr", "it", "admin", "management", "committee", "board", "crew", "squad", "family", "everybody", "someone", "anyone", "whom", "concerned", "recipient", "stakeholder", "stakeholders", "colleague"]);
/** Sign-off phrases — shared by discovery (learn the name after it) and re-identification (put the preferred form back). */
const SIGNOFF_PHRASE = "thanks(?: a lot| so much| again)?|thank you|many thanks|best(?: regards| wishes)?|kind regards|warm regards|warmest regards|regards|cheers|sincerely|yours(?: sincerely| faithfully| truly)?|talk soon|speak soon|all the best|take care|with thanks|with gratitude";
const NAME_WORD = "[A-ZÀ-Þ][a-zà-ÿ'’-]{1,}";
/** "Hi Amy," / "Dear Mr Byrne," / "Hello Amy and Tom" at the start of a line. */
const GREETING_RE = new RegExp(`(?:^|\\n)\\s*(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\\s+(?:mr|mrs|ms|dr|prof)?\\.?\\s*(${NAME_WORD}(?:\\s+${NAME_WORD})?)\\s*(?:,|!|\\.|\\n|$)`, "gi");
/** "Thanks,\nAlexander" / "Kind regards\nAmy Byrne" — the name line right after a sign-off phrase. */
const SIGNOFF_RE = new RegExp(`(?:${SIGNOFF_PHRASE})[,.!]?[ \\t]*\\r?\\n[ \\t]*(${NAME_WORD}(?:[ \\t]+${NAME_WORD}){0,2})[ \\t]*(?:\\r?\\n|$)`, "gi");

/** A header with no display name leaves name = address; show "Steven Larkin" rather than the raw address in generated copy. */
function displayName(p: { name: string; email: string }): string {
  const n = p.name.trim();
  if (n && !n.includes("@")) return n;
  const local = (n || p.email).split("@")[0] ?? "";
  return local.split(/[._-]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || n;
}

export class Pseudonymizer {
  private tokenByEmail = new Map<string, string>();
  /** Names learned from greetings / sign-offs (no email) — lower-cased name → token + the form as written. */
  private tokenByName = new Map<string, { token: string; form: string }>();
  private realByToken = new Map<string, { name: string; email: string }>();
  private counter = 0;
  private selfEmail: string | null = null;
  /** How often each sign-off form was seen per token — re-identification of a sign-off uses the most frequent form (XAV-11). */
  private signoffForms = new Map<string, Map<string, number>>();

  /**
   * The user's own address. Their sign-offs vary ("Alexander", "Alex Hartley",
   * "Alexander Hartley") — all merge into the ONE self token so nothing of the
   * user's name reaches the model and drafts re-identify to a single clean name.
   * Other people only merge on an exact name part ("Amy" ↔ "Amy Byrne").
   */
  setSelf(email: string): void { this.selfEmail = email.toLowerCase(); }

  tokenFor(person: { name: string; email: string }): string {
    const key = person.email.toLowerCase();
    let token = this.tokenByEmail.get(key);
    if (!token) {
      token = `PERSON_${++this.counter}`;
      this.tokenByEmail.set(key, token);
      this.realByToken.set(token, person);
    }
    return token;
  }

  /**
   * Token for a bare name (no address) — a greeting/sign-off name, or the user's own
   * sign-off. Reuses an existing person's token when the name is one of their name
   * parts ("Amy" ↔ "Amy Byrne <amy@…>"), so re-identification stays consistent.
   */
  tokenForName(name: string): string {
    const key = name.trim().toLowerCase();
    const hit = this.tokenByName.get(key);
    if (hit) return hit.token;
    const words = key.split(/\s+/);
    for (const [token, person] of this.realByToken) {
      if (!person.email) continue; // only merge into people we know by address; bare names stay distinct from each other
      const parts = person.name.toLowerCase().split(/[\s.]+/).filter((p) => p.length >= 3);
      const isSelf = person.email.toLowerCase() === this.selfEmail;
      // Others: every word is an exact name part ("Amy" ↔ "Amy Byrne"). Self: nickname/prefix forms merge too
      // ("Alex" ↔ "Alexander", "Alexander Hartley" ↔ "Alex Hartley").
      const fits = (w: string) => parts.some((p) => p === w || (isSelf && w.length >= 4 && p.length >= 4 && (p.startsWith(w) || w.startsWith(p))));
      if (person.name.toLowerCase() === key || words.every(fits)) {
        this.tokenByName.set(key, { token, form: name.trim() });
        return token;
      }
    }
    const token = `PERSON_${++this.counter}`;
    this.tokenByName.set(key, { token, form: name.trim() });
    this.realByToken.set(token, { name: name.trim(), email: "" });
    return token;
  }

  /** Learn names that appear in greeting / sign-off positions of this text. */
  private discoverNames(text: string): void {
    for (const re of [GREETING_RE, SIGNOFF_RE]) {
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const raw = (m[1] ?? "").trim();
        const wordsOf = raw.split(/\s+/);
        // The regexes are case-insensitive for the sign-off phrase; the NAME itself must be capitalised ("Alexander", not "thanks").
        // …and not an all-caps acronym ("NWVC", "HR") or a generic role word ("Volunteer", "Customer").
        if (!raw || wordsOf.some((w) => NOT_A_NAME.has(w.toLowerCase()) || w.length < 3 || !/^[A-ZÀ-Þ]/.test(w) || /^[A-ZÀ-Þ0-9&.-]+$/.test(w))) continue;
        const token = this.tokenForName(raw);
        if (re === SIGNOFF_RE) { const f = this.signoffForms.get(token) ?? new Map<string, number>(); f.set(raw, (f.get(raw) ?? 0) + 1); this.signoffForms.set(token, f); }
      }
    }
  }

  /** The sign-off form seen most often for a token ("Alexander" over the Gmail display name "Alex Hartley"). */
  private preferredSignoff(token: string): string | undefined {
    const f = this.signoffForms.get(token);
    return f ? [...f.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] : undefined;
  }

  /**
   * Replace known names/emails and identifying numbers inside free text.
   * Found in the Drafting validation (2026-08-19): greetings/sign-offs carry
   * FIRST names, phone numbers are written with spaces, and Eircodes are
   * alphanumeric — none of which the original full-name + digit-run pass
   * caught. Each is handled below; the model only ever sees tokens.
   */
  scrubText(text: string): string {
    // Untrusted mail can contain a literal "PERSON_4" to hijack rehydration:
    // the model would echo it and reidentify() would expand it into an
    // unrelated real contact's name. Neutralize any placeholder shape that
    // arrives IN the source, before we mint tokens of our own.
    let out = text.replace(/PERSON_(\d+)/g, "PERSON\u2011$1");
    this.discoverNames(out);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wholeWord = (w: string) => new RegExp(`(^|[^A-Za-zÀ-ÿ])${esc(w)}(?=$|[^A-Za-zÀ-ÿ])`, "g");
    // Names learned without an address (sign-offs, greetings, the user's own name) go FIRST, longest first, so a
    // multi-word form ("Alex Hartley") is replaced whole before the per-part passes below can split it.
    // Case-sensitive on the form as written, so a sign-off "Will" never eats the verb "will".
    const learned = [...this.tokenByName.values()].sort((a, b) => b.form.length - a.form.length);
    for (const { token, form } of learned.filter((x) => /\s/.test(x.form))) out = out.replace(wholeWord(form), `$1${token}`);
    for (const [email, token] of this.tokenByEmail) {
      const person = this.realByToken.get(token)!;
      out = out.split(email).join(token);
      // Only replace names long enough to not shred normal words ("Al", "Ed").
      if (person.name.length >= 4 && person.name !== email) {
        out = out.split(person.name).join(token);
      }
      // First / given-name forms as whole words ("Hi Jessica", "Thanks, Alex"), ≥3 chars,
      // only for tokens we know — the greeting shape survives, the identity does not.
      for (const part of person.name.split(/\s+/).filter((w) => w.length >= 3 && /^[A-Za-zÀ-ÿ'’-]+$/.test(w))) {
        out = out.replace(wholeWord(part), `$1${token}`);
      }
    }
    // Single-word learned names after the per-person passes (so "Amy Byrne" was already taken whole).
    for (const { token, form } of learned.filter((x) => !/\s/.test(x.form))) out = out.replace(wholeWord(form), `$1${token}`);
    // Any generic email that wasn't a known person (cc's, footers) → [EMAIL].
    out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[EMAIL]");
    // Phone numbers written with separators (+353 800 555 012, 01 555 0100) → [PHONE].
    out = out.replace(/(?<![\w-])\+?\d[\d\s().-]{7,}\d(?![\w-])/g, (m) => (/\d{4}-\d{2}-\d{2}/.test(m) ? m : "[PHONE]"));
    // Irish Eircodes / UK-style postcodes (alphanumeric, no digit run) → [POSTCODE].
    out = out.replace(/\b[A-Z]\d{2}\s?[A-Z0-9]{4}\b|\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/g, "[POSTCODE]");
    // Digit runs of 4+ (OTP, card fragments, references). Extraction of needed
    // numbers (OTP, flight no.) happens BEFORE this in the pipeline.
    return out.replace(/\d{4,}/g, "[NUM]");
  }

  pseudonymize(msg: NormalizedMessage): PseudonymizedMessage {
    const fromToken = this.tokenFor(msg.from);
    return {
      id: msg.id,
      threadId: msg.threadId,
      fromToken,
      fromDomain: msg.from.email.split("@")[1] ?? "",
      subject: this.scrubText(msg.subject),
      bodyText: this.scrubText(msg.bodyText),
      receivedAt: msg.receivedAt,
      hasListUnsubscribe: msg.hasListUnsubscribe,
      isFromNoReply: msg.isFromNoReply,
      isSentByMe: msg.isSentByMe,
    };
  }

  /** Swap PERSON_n tokens back to real display names in generated copy (whole tokens only — PERSON_1 ≠ PERSON_10). */
  reidentify(text: string): string {
    const name = (n: string) => { const p = this.realByToken.get(`PERSON_${n}`); return p ? displayName(p) : null; };
    let out = text;
    // Greeting position → first name ("Dear Steven," not "Dear Steven Larkin,").
    out = out.replace(/(^|\n)(\s*(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\s+)PERSON_(\d+)\b/gi, (w, pre: string, greet: string, n: string) => { const nm = name(n); return nm ? `${pre}${greet}${nm.split(/\s+/)[0]}` : w; });
    // Sign-off position → the form that person (usually the user) actually signs with most often.
    out = out.replace(new RegExp(`((?:${SIGNOFF_PHRASE})[,.!]?[ \\t]*\\r?\\n[ \\t]*(?:\\r?\\n)?[ \\t]*)PERSON_(\\d+)\\b`, "gi"), (w, pre: string, n: string) => { const nm = this.preferredSignoff(`PERSON_${n}`) ?? name(n); return nm ? `${pre}${nm}` : w; });
    return out.replace(/PERSON_(\d+)\b/g, (whole, n: string) => name(n) ?? whole);
  }

  personFor(token: string): { name: string; email: string } | undefined {
    return this.realByToken.get(token);
  }
}
