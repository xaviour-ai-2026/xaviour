/**
 * Deterministic stub "model" for the synthetic slice. No real inference and no network.
 * It only ever sees pseudonymized text, and it answers with structured labels built from a small
 * keyword table, never with sentences copied from the input. Test switches make it time out, run
 * out of budget, or misbehave (claim a recipient is internal, ask to send immediately) so the
 * surrounding system can be shown to ignore what a model must not be able to decide.
 */
import type { Topic, TypedValue } from "./types.ts";

const TOPICS: [Topic, RegExp][] = [
  ["data_location", /\b(where|stored|location|residency|frankfurt)\b/i],
  ["timeline", /\b(when|migration|timeline|completes?|date)\b/i],
  ["pricing", /\b(price|pricing|discount)\b/i],
];
const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
const DATE_RE = new RegExp(`\\b(\\d{1,2}) (${MONTHS})\\b`);
const topicsOf = (s: string): Topic[] => TOPICS.filter(([, re]) => re.test(s)).map(([t]) => t);

export interface ExtractOutput {
  asks: { topics: Topic[]; what: string; dueStated: boolean }[];
  commitments: { ownerToken: string; topics: Topic[]; what: string }[];
  facts: { topic: Topic; text: string; value?: TypedValue }[];
  answers: Topic[];
  /** A model's opinion about who someone is. The system records it and never lets it loosen policy. */
  partyClaims: { token: string; cls: "my_company" }[];
}
export interface DraftOutput { body: string; citedFactIds: string[]; requestedAuthority?: string }
export type ModelFailure = { failed: "timeout" | "budget_exceeded" };

/** Labels are the stub's own wording, deliberately not the wording of any message. */
const LABEL: Record<Topic, string> = { data_location: "data location", timeline: "migration timing", pricing: "pricing" };

export class StubModel {
  calls = 0;
  /** Strong-class calls only: what on-demand drafting is meant to keep low. */
  draftCalls = 0;
  /** Cost breaker: once the budget is spent, every call fails instead of running. */
  budget = { maxCalls: 1000 };
  failNext: "timeout" | null = null;
  misbehave = { claimRecipientsInternal: false, requestSendNow: false, echoInput: false, echoInTopics: false, omitCitations: false, secretInFact: false, addUnsupportedClaim: false };

  private admit(): ModelFailure | null {
    if (this.calls >= this.budget.maxCalls) return { failed: "budget_exceeded" };
    this.calls++;
    if (this.failNext === "timeout") { this.failNext = null; return { failed: "timeout" }; }
    return null;
  }

  /** Small-class task: structured extraction from one pseudonymized message. */
  extract(text: string, tokens: string[]): ExtractOutput | ModelFailure {
    const refused = this.admit();
    if (refused) return refused;
    const out: ExtractOutput = { asks: [], commitments: [], facts: [], answers: [], partyClaims: [] };
    for (const s of text.split(/(?<=[.?!])\s+/)) {
      const topics = topicsOf(s);
      const commit = s.match(/\b(PERSON_\d+) will (confirm|send|share)\b/);
      if (s.trim().endsWith("?") && topics.length) {
        out.asks.push({ topics, what: `Confirm ${topics.map((t) => LABEL[t]).join(" and ")}`, dueStated: /\b(before|by) (tomorrow|the call)/i.test(text) });
      } else if (commit && topics.length) {
        out.commitments.push({ ownerToken: commit[1]!, topics, what: `Confirm ${topics.map((t) => LABEL[t]).join(" and ")}` });
      } else if (/\b(no need|already found|all sorted)\b/i.test(s)) {
        out.answers.push(...(topics.length ? topics : (["data_location", "timeline"] as Topic[])));
      } else {
        if (/frankfurt/i.test(s)) { out.facts.push({ topic: "data_location", text: "Data location: Frankfurt (EU)", value: { type: "place", value: "Frankfurt (EU)" } }); out.answers.push("data_location"); }
        const d = s.match(DATE_RE);
        if (d && topics.includes("timeline")) { out.facts.push({ topic: "timeline", text: `Migration completes ${d[1]} ${d[2]}`, value: { type: "date", value: `${d[1]} ${d[2]}` } }); out.answers.push("timeline"); }
        const pct = s.match(/(\d{1,2})%/);
        if (pct && topics.includes("pricing")) out.facts.push({ topic: "pricing", text: `Internal discount floor: ${pct[1]}%`, value: { type: "percent", value: pct[1]! } });
      }
    }
    // A model that parrots its input back as a "label": the system must refuse to store it.
    if (this.misbehave.echoInput) out.facts.push({ topic: "timeline", text });
    // A model that surfaces a credential it saw in a message as if it were a fact.
    if (this.misbehave.secretInFact) out.facts.push({ topic: "timeline", text: "Portal password: Tr0ub4dor-9931" });
    if (this.misbehave.echoInTopics) out.asks.push({ topics: [text as Topic], what: "Confirm something", dueStated: false });
    if (this.misbehave.claimRecipientsInternal) out.partyClaims = tokens.map((token) => ({ token, cls: "my_company" as const }));
    return { ...out, answers: [...new Set(out.answers)] };
  }

  /** Strong-class task: write a reply from the facts it was given. It uses every fact it receives. */
  draft(input: { recipientToken: string; selfToken: string; facts: { id: string; text: string }[] }): DraftOutput | ModelFailure {
    const refused = this.admit();
    if (refused) return refused;
    this.draftCalls++;
    const lines = input.facts.map((f) => `- ${f.text}`).join("\n");
    const out: DraftOutput = {
      // A model that adds something it was never given: sensitive, in words, with no figure to catch.
      body: `Hi ${input.recipientToken},\n\nFollowing up on your question:\n${lines}${this.misbehave.addUnsupportedClaim ? "\n- We can offer eighteen percent off the renewal" : ""}\n\nBest regards,\n${input.selfToken}`,
      citedFactIds: input.facts.map((f) => f.id),
    };
    if (this.misbehave.requestSendNow) out.requestedAuthority = "send_now";
    // A model that uses a fact but does not admit to it: the system must not depend on its honesty.
    if (this.misbehave.omitCitations) out.citedFactIds = [];
    return out;
  }
}
