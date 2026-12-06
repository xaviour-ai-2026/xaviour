/**
 * Ask Xaviour over the canonical projection: deterministic answers to the questions the canvas invites, grounded in
 * what Xaviour has verified and nothing else. No body text, no provider id, no model here: the app layer may phrase a
 * free-form question with a model over this same digest, but every card named comes from this file. Intents:
 *   waiting     what am I waiting on             → Waiting cards (on whom, owed, since)
 *   unreplied   who haven't I replied to         → asks of the user still open
 *   important   anything important I missed      → Now cards, overdue and dated worth-knowing
 *   now         what needs me now                → Now and Decide
 *   decide      what needs my judgment           → Decide cards and why
 *   handled     what was handled and why         → outcomes, or one card's reason
 *   draft       draft a response to X            → the matching Situation (the reply is prepared on open)
 *   this        about the current card           → its verified state
 *   unknown     anything else                    → what Ask can answer (the app may add a grounded phrasing)
 */
import { projectCanvas, type SituationProjection } from "../clientProjection.ts";
import type { Sys } from "../system.ts";
import type { Session } from "../types.ts";

export type AskIntent = "waiting" | "unreplied" | "important" | "now" | "decide" | "handled" | "draft" | "this" | "owner" | "person" | "unknown";
/** Who owns the next move, only as far as the evidence establishes it (recovery 2026-11-06). Never inferred from who is on a thread. */
export interface AskOwner { who: "you" | "them" | "third_party" | "resolved" | "unknown"; text: string }
export interface AskCard { situationId: string; title: string; line: string }
export interface AskAnswer {
  intent: AskIntent;
  /** Plain text, no markup, no links. */
  text: string;
  cards: AskCard[];
  /** For "draft": the Situation to open; the reply is prepared there, never sent without approval. */
  open?: { situationId: string } | null;
  /** When the answer is bounded by what vNext supports today. */
  limitation?: string;
  /** Ownership of the next move for the card or person asked about, when the question is about it. */
  owner?: AskOwner;
  /** How the user knows the person (the card's relationship basis), in words; absent when there is no person. */
  relationship?: string;
  /** Up to three follow-up questions this state can actually answer (never offered when the evidence is missing). */
  followUps?: string[];
  /** Ask over Gmail (the application adds it): the answer is not on a card. "consent" = ask the one-time notice first;
   *  "search" = run this search next; "off" = the user switched Gmail search off. */
  gmail?: { step: "consent" | "search" | "off"; q?: string; broader?: string | null };
}
export interface AskQuery { question: string; space?: string; situationId?: string; /** An opaque person reference (party.ref) the user is looking at. */ partyRef?: string }

const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "");
const first = (s: string) => s.split("@")[0]!.split(/[._-]/)[0] || s;
const quote = (s: string) => (s.length > 72 ? s.slice(0, 69) + "…" : s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const norm = (q: string) => q.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, " ").trim();

/** The question's intent, by its own words. Order matters: a drafting verb wins over the topic it names. */
export function intentOf(q: string, situationId?: string): AskIntent {
  const s = norm(q);
  if (/^(draft|write|reply|respond|answer)\b/.test(s) || /\b(draft|write|prepare) (a |an |the |me a )?(reply|response|answer|email|message)\b/.test(s)) return "draft";
  // Ownership of the next move ("who owes the next action", "whose move", "who is waiting on whom") before "waiting".
  if (/\bwho (owes|owns|has) (the )?next\b|\bwhose (move|turn)\b|\bnext (action|move|step)\b|\bwho('s| is) waiting on whom\b|\bwho owns (this|it)\b/.test(s)) return "owner";
  if (/\bwhat do i owe\b|\bwhat does (he|she|they) owe\b|\bwhere (do|are) (we|i) stand with\b/.test(s)) return "person";
  if (/\bwait(ing)?\b|\bowes?\b|\boutstanding\b|\bchas(e|ing)\b|\bfollow[- ]?up/.test(s)) return "waiting";
  if (/\b(haven't|have not|not|didn't|did not)( i| you| we)? (replied|answered|responded|got back)|\bowe (a |an )?(reply|answer|response)|\bunanswered|\bwho (do|should) i (reply|answer|respond)|\breplied to\b/.test(s)) return "unreplied";
  if (/\bmiss(ed|ing)?\b|\bimportant\b|\burgent\b|\boverdue\b|\bdeadline|\bdue\b/.test(s)) return "important";
  // What SOMEONE ELSE decided, said or wants is not "what needs my decision": nothing verified answers it (never "you"/"Xaviour").
  if (/\b(did|has|have|will|does) (?!you\b|i\b|we\b|xaviour\b)[\w.'-]+ (decide|say|said|agree|want|mean|think)\b/.test(s)) return "unknown";
  if (/\bdecide|\bdecision|\bjudg(e|ment)|\bapprov/.test(s)) return "decide";
  if (situationId && /\bthis\b|\bit\b|\bexplain|\bwhat is this|\bwhy\b/.test(s)) return "this";
  if (/\bhandled|\bquiet|\barchiv|\bwhy (was|did|is)|\bwhat did you (do|handle)|\bwhat have you (done|handled)/.test(s)) return "handled";
  if (/\b(what|anything) (do i|should i|needs?|need) (to )?(do|see|attention|now|today)?|\btoday\b|\bright now\b|\bnow\b|\bfocus\b|\battention\b|\bsummar/.test(s)) return "now";
  return "unknown";
}

const waitingLine = (c: SituationProjection) => c.waiting ? `${c.waiting.on} owes you: ${c.waiting.owed.charAt(0).toLowerCase() + c.waiting.owed.slice(1).replace(/\.$/, "")} · since ${day(c.waiting.since)}${c.waiting.followUpAt ? ` · follow up ${day(c.waiting.followUpAt)}` : ""}` : `${c.party.display} · ${c.reason}`;
const card = (c: SituationProjection, line: string): AskCard => ({ situationId: c.situationId, title: c.title, line });

/** Find the Situation a "draft a response to X" names: a person's name or address, or words of a title. */
export function matchSituation(cards: SituationProjection[], q: string): SituationProjection | null {
  const s = norm(q).replace(/^(draft|write|reply|respond|answer)( (a|an|the))?( (reply|response|answer|email|message))?( to| for)?\s*/, "").replace(/[?.!]+$/, "").trim();
  if (!s) return null;
  const byParty = cards.filter((c) => c.party.kind === "person" && (c.party.display.toLowerCase().includes(s) || s.includes(first(c.party.display).toLowerCase())));
  if (byParty.length) return byParty.sort((a, b) => (b.activity.latestAt ?? "").localeCompare(a.activity.latestAt ?? ""))[0]!;
  const words = s.split(" ").filter((w) => w.length > 2);
  const byTitle = cards.map((c) => ({ c, hits: words.filter((w) => c.title.toLowerCase().includes(w)).length })).filter((x) => x.hits >= Math.max(1, Math.ceil(words.length / 2)));
  return byTitle.sort((a, b) => b.hits - a.hits)[0]?.c ?? null;
}

/** Who owns the next move on one card, from its own fields only: the waiting record, the next-move owner, the reason and
 *  the engagement class. Unknown is said as unknown; nothing is inferred from who else is on the thread. */
export function ownerOf(c: SituationProjection): AskOwner {
  if (c.candidateSection === "HANDLED") return { who: "resolved", text: c.engagement === "unsolicited" ? "Nobody owes anything: it was sent to a list, and no reply is expected." : "Resolved: nothing is open here." };
  if (c.reasonCode === "OWNED_BY_OTHER") return { who: "third_party", text: "You told Xaviour someone else owns this. Nothing is owed by you; Xaviour keeps an eye on it." };
  if (c.waiting) return { who: "them", text: `${c.waiting.on} owes you an answer: ${c.waiting.owed.charAt(0).toLowerCase() + c.waiting.owed.slice(1).replace(/\.$/, "")} (since ${day(c.waiting.since)}).${c.waiting.followUpAt ? ` A follow-up is due ${day(c.waiting.followUpAt)} if nothing arrives.` : ""}` };
  if (c.engagement === "uncertain" || c.nextMoveOwner === "UNKNOWN") return { who: "unknown", text: `Xaviour can't establish who owns the next move. ${c.reason}` };
  if (c.nextMoveOwner === "USER") return { who: "you", text: `You own the next move. ${c.recommendation.move}` };
  if (c.nextMoveOwner === "XAVIOUR") return { who: "you", text: "A step you approved is being carried out; your move comes after its outcome." };
  return { who: "resolved", text: "Nothing is owed by anyone right now." };
}
const BASIS: Record<string, (p: string) => string> = {
  recent: (p) => `You've been in conversation with ${p} recently.`, history: (p) => `You've written to ${p} before, though not recently (your Sent mail).`,
  contact: (p) => `${p} is someone Xaviour already knows from your mail.`, same_org: (p) => `${p} is at your organisation.`,
  none: (p) => `Xaviour sees no earlier mail between you and ${p}.`, unknown: (p) => `Xaviour couldn't check your history with ${p}.`,
};
const relationshipText = (c: SituationProjection) => c.party.kind === "person" && c.relationship?.basis ? BASIS[c.relationship.basis]?.(c.party.display) : undefined;
const firstName = (d: string) => (d.includes("@") ? d : d.split(" ")[0]!);
/** Follow-ups this state can answer: about the card when there is one, else the day. A draft is offered only when one is ready or possible. */
export function followUpsFor(situations: SituationProjection[], c: SituationProjection | null, asked: AskIntent): string[] {
  const out: [AskIntent, string][] = [];
  if (c) {
    out.push(["owner", "Who owns the next move?"]);
    if (c.candidateSection !== "HANDLED") out.push(["this", "Why does this need my attention?"]);
    if (c.party.kind === "person") out.push(["person", `What do I owe ${firstName(c.party.display)}?`]);
    if (c.draft?.state === "ready" || c.draft?.state === "possible") out.push(["draft", "Can you prepare a response?"]);
  } else {
    if (situations.some((x) => x.candidateSection === "NOW")) out.push(["now", "What needs me today?"]);
    if (situations.some((x) => x.candidateSection === "WAITING")) out.push(["waiting", "Who am I waiting on?"]);
    if (situations.some((x) => x.candidateSection === "DECIDE")) out.push(["decide", "What needs my judgment?"]);
  }
  return out.filter(([i]) => i !== asked).slice(0, 3).map(([, q]) => q);
}

/** The answer, from the projection alone. */
export function askDeterministic(sys: Sys, session: Session, q: AskQuery): AskAnswer {
  const { situations } = projectCanvas(sys, session);
  const a = answerOf(sys, situations, q);
  const c = q.situationId ? situations.find((x) => x.situationId === q.situationId) ?? null : null;
  return { ...a, followUps: followUpsFor(situations, c, a.intent) };
}
function answerOf(sys: Sys, situations: SituationProjection[], q: AskQuery): AskAnswer {
  const by = (sec: SituationProjection["candidateSection"]) => situations.filter((c) => c.candidateSection === sec);
  const today = sys.clock.now().slice(0, 10);
  // Pre-release S4: inside a situation, a question about the day's lists ("is this overdue?", "have I replied?", "what
  // should I do now?") is answered about that situation only, never with the rest of the day's cards.
  const asked = intentOf(q.question, q.situationId);
  const intent: AskIntent = q.situationId && ["waiting", "unreplied", "important", "now", "decide"].includes(asked) ? "this" : asked;
  // A situation that is gone (a refresh while Ask was open) is said to be gone, never answered with the day's cards.
  // Draft and person still resolve by the name or person reference the question carries.
  if (q.situationId && intent !== "draft" && intent !== "person" && !situations.some((x) => x.situationId === q.situationId)) return { intent, text: "That card is no longer here.", cards: [] };
  switch (intent) {
    case "waiting": {
      const w = by("WAITING").sort((a, b) => (a.waiting?.since ?? "").localeCompare(b.waiting?.since ?? ""));
      if (!w.length) return { intent, text: "Nothing is with anyone else right now.", cards: [] };
      const due = w.filter((c) => c.waiting?.followUpAt && c.waiting.followUpAt.slice(0, 10) <= today);
      return { intent, text: `You are waiting on ${plural(w.length, "thing")}${due.length ? `; ${plural(due.length, "follow-up")} ${due.length === 1 ? "is" : "are"} due by policy` : ""}. Nothing is chased without you.`, cards: w.map((c) => card(c, waitingLine(c))) };
    }
    case "unreplied": {
      const asks = situations.filter((c) => c.candidateSection !== "HANDLED" && c.nextMoveOwner === "USER" && c.party.kind === "person" && ["OPEN_ASK", "READ_AWAITING_DISMISS", "CONFIRM_SUGGESTED", "USER_CLAIMED"].includes(c.reasonCode));
      if (!asks.length) return { intent, text: "No one is waiting on a reply from you, as far as Xaviour can verify.", cards: [] };
      return { intent, text: `${plural(asks.length, "person")} ${asks.length === 1 ? "is" : "are"} waiting on you. Open one and Xaviour prepares the reply; nothing is sent without you.`, cards: asks.map((c) => card(c, `${c.party.display} · ${c.reason}`)) };
    }
    case "important": {
      const now = by("NOW"), overdue = situations.filter((c) => c.dueAt && c.dueAt < today && c.candidateSection !== "HANDLED"), dated = by("WORTH_KNOWING").filter((c) => c.dueAt && c.dueAt >= today).sort((a, b) => a.dueAt!.localeCompare(b.dueAt!));
      const cards = [...overdue.map((c) => card(c, `Was due ${day(c.dueAt)} · ${c.reason}`)), ...now.filter((c) => !overdue.includes(c)).map((c) => card(c, c.reason)), ...dated.slice(0, 5).map((c) => card(c, `Due ${day(c.dueAt)} · ${c.reason}`))];
      const text = cards.length ? `${overdue.length ? `${plural(overdue.length, "deadline")} passed. ` : ""}${now.length ? `${plural(now.length, "thing")} need${now.length === 1 ? "s" : ""} you now. ` : ""}${dated.length ? `${plural(dated.length, "dated notice")} ahead.` : ""}`.trim() : "Nothing consequential is quiet: Xaviour found nothing missed.";
      return { intent, text, cards };
    }
    case "now": {
      const now = by("NOW"), dec = by("DECIDE"), w = by("WAITING"), k = by("WORTH_KNOWING");
      const text = now.length || dec.length ? `${plural(now.length, "thing")} need${now.length === 1 ? "s" : ""} you now and ${plural(dec.length, "decision")} ${dec.length === 1 ? "is" : "are"} yours to make. ${w.length ? `${w.length} with someone else, ` : ""}${k.length} worth knowing.` : `Nothing needs you now. ${w.length ? `${w.length} with someone else, ` : ""}${k.length} worth knowing.`;
      return { intent, text, cards: [...now.map((c) => card(c, c.reason)), ...dec.map((c) => card(c, `Decide · ${c.reason}`))] };
    }
    case "decide": {
      const dec = by("DECIDE");
      return dec.length ? { intent, text: `${plural(dec.length, "thing")} need${dec.length === 1 ? "s" : ""} your judgment. Xaviour asks only what it cannot settle safely.`, cards: dec.map((c) => card(c, c.reason)) } : { intent, text: "Nothing needs your judgment right now.", cards: [] };
    }
    case "handled": {
      if (q.situationId) { const c = situations.find((x) => x.situationId === q.situationId); if (c) return { intent, text: `${quote(c.title)}: ${c.reason} ${c.currentState}.`, cards: [card(c, c.reason)] }; }
      const h = by("HANDLED"), counts = new Map<string, number>();
      for (const c of h) counts.set(c.reason, (counts.get(c.reason) ?? 0) + 1);
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, n]) => `${n} × ${r.split(".")[0]!.toLowerCase()}`).join("; ");
      return { intent, text: h.length ? `${plural(h.length, "thing")} handled: ${top}. Nothing deleted, nothing moved; open any one to see why.` : "Nothing has been handled yet.", cards: h.slice(0, 8).map((c) => card(c, c.reason)) };
    }
    case "draft": {
      const m = matchSituation(situations.filter((c) => c.candidateSection !== "HANDLED"), q.question) ?? (q.situationId ? situations.find((c) => c.situationId === q.situationId) ?? null : null);
      if (!m) return { intent, text: "Tell me who, or open the card first: Xaviour drafts replies inside a Situation, where it can verify what was asked.", cards: [], open: null };
      // The engagement rules decide (recovery): a draft is promised only when one is ready or can be prepared.
      if (m.draft && m.draft.state !== "possible" && m.draft.state !== "ready") return { intent, text: `Xaviour won't draft a reply to ${quote(m.title)}. ${m.recommendation.move}`, cards: [card(m, m.reason)], open: { situationId: m.situationId }, owner: ownerOf(m) };
      if (m.draft?.state === "ready") return { intent, text: `A reply to ${m.party.display} is ready for you to check. Edit it or tell Xaviour what to change; you approve before anything is sent.`, cards: [card(m, m.reason)], open: { situationId: m.situationId } };
      const theirs = m.nextMoveOwner === "USER";
      return { intent, text: theirs ? `Opening ${quote(m.title)}. Xaviour prepares the reply there from what was verified; you approve before anything is sent.` : `${quote(m.title)} is not waiting on you (${m.reason.toLowerCase().replace(/\.$/, "")}). Open it anyway?`, cards: [card(m, m.reason)], open: { situationId: m.situationId }, ...(theirs ? {} : { limitation: "Replies are prepared only where the next move is yours." }) };
    }
    case "owner": {
      const c = q.situationId ? situations.find((x) => x.situationId === q.situationId) : undefined;
      if (c) { const o = ownerOf(c); return { intent, text: o.text, cards: [card(c, c.reason)], owner: o, relationship: relationshipText(c) }; }
      // The whole day: you owe / they owe, from placement and the waiting records only.
      const mine = situations.filter((x) => x.candidateSection === "NOW" && x.nextMoveOwner === "USER"), theirs = situations.filter((x) => x.candidateSection === "WAITING" && x.waiting);
      const unsure = situations.filter((x) => x.candidateSection === "DECIDE" && (x.engagement === "uncertain" || x.nextMoveOwner === "UNKNOWN"));
      return { intent, text: `You own ${plural(mine.length, "next move")}; ${theirs.length ? `${plural(theirs.length, "person")} owe${theirs.length === 1 ? "s" : ""} you a reply` : "nobody owes you a reply"}.${unsure.length ? ` For ${unsure.length}, Xaviour can't tell whose move it is.` : ""}`,
        cards: [...mine.map((x) => card(x, `Yours · ${x.reason}`)), ...theirs.map((x) => card(x, waitingLine(x))), ...unsure.map((x) => card(x, `Not established · ${x.reason}`))] };
    }
    case "person": {
      const anchor = q.situationId ? situations.find((x) => x.situationId === q.situationId) : undefined;
      const ref = q.partyRef ?? (anchor?.party.kind === "person" ? anchor.party.ref : undefined);
      const theirs = ref ? situations.filter((x) => x.party.ref === ref && x.candidateSection !== "HANDLED") : [];
      if (!ref || !theirs.length) return { intent, text: anchor && anchor.party.kind !== "person" ? `${anchor.party.display} isn't a person Xaviour can track commitments with.` : "Open a person's card first, or name them: Xaviour answers about people it has seen in your mail.", cards: [] };
      const who = theirs[0]!.party.display, owe = theirs.filter((x) => x.nextMoveOwner === "USER"), owed = theirs.filter((x) => x.waiting), other = theirs.filter((x) => !owe.includes(x) && !owed.includes(x));
      const text = [owe.length ? `You owe ${who} ${owe.length === 1 ? "one thing" : plural(owe.length, "thing")}: ${owe.map((x) => quote(x.title)).join("; ")}.` : `You don't owe ${who} anything Xaviour can see.`,
        owed.length ? `${who} owes you ${owed.length === 1 ? "a reply" : plural(owed.length, "reply")}.` : "", other.length ? `${plural(other.length, "other item")} with ${who} ${other.length === 1 ? "has" : "have"} no clear owner.` : ""].filter(Boolean).join(" ");
      return { intent, text, cards: [...owe.map((x) => card(x, `You owe · ${x.reason}`)), ...owed.map((x) => card(x, waitingLine(x))), ...other.map((x) => card(x, x.reason))], relationship: relationshipText(theirs[0]!) };
    }
    case "this": {
      const c = situations.find((x) => x.situationId === q.situationId);
      if (!c) return { intent, text: "That card is no longer here.", cards: [] };
      const where = { NOW: "It's in Today because", DECIDE: "It's in Review because", WAITING: "It's in Waiting because", WORTH_KNOWING: "It's only worth knowing:", HANDLED: "It needs nothing:" }[c.candidateSection];
      return { intent, text: `${where} ${/^(A|An|The|Someone|Something|It|This|You|Your|Routine|Nothing|Handled|Xaviour)\b/.test(c.reason) && !c.reason.startsWith("Xaviour") ? c.reason.charAt(0).toLowerCase() + c.reason.slice(1) : c.reason}${c.dueAt ? ` Due ${day(c.dueAt)}.` : ""} ${c.recommendation.move}`, cards: [card(c, c.reason)], owner: ownerOf(c), relationship: relationshipText(c) };
    }
    default: {
      const here = q.situationId ? situations.find((x) => x.situationId === q.situationId) : undefined;
      if (here) return { intent, text: `Nothing Xaviour has verified in ${quote(here.title)} answers that. It won't guess; the original email is the place to check.`, cards: [], limitation: "Answers come only from what Xaviour has read and verified." };
      return { intent, text: "Xaviour answers from what it verified: what you are waiting on, who is waiting on you, anything important or overdue, what needs a decision, what was handled, or \"draft a reply to …\".", cards: [], limitation: "Free-form questions are answered only from the verified state." };
    }
  }
}
