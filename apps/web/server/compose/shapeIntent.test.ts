/**
 * Intent-first compose tests — the structured path and the provider seam.
 * No Bedrock, no Gmail, no database, no disk. Run: pnpm test:compose
 *
 * The load-bearing claims proved here:
 *  1. the structured path recomposes the user's OWN words and adds nothing but
 *     a greeting and a sign-off (checked word by word, not by eyeball);
 *  2. meta-directives are removed and third-person becomes second-person;
 *  3. tone is REBUILT, never chained — formal twice == formal once, and
 *     warm-then-formal == formal;
 *  4. the subject comes from the leading clause;
 *  5. with no adjudicator configured, no model call is even attempted — with a
 *     positive control so that assertion cannot pass vacuously.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getAIProvider } from "../ai/AIProvider";
import { TransientProviderError, type AdjudicationProvider, type ProviderResult } from "../ai/adjudicator";
import { deriveCore, deriveSubject, shapeIntent, SHAPE_SYSTEM_PROMPT } from "./shapeIntent";

const MAYA = ["Maya Doyle"];
const ME = "Alexander";

/** Words the wrapper and the person-fix may legitimately add to the body. */
const WRAPPER_WORDS = new Set([
  "hi", "dear", "maya", "there", "best", "kind", "regards", "alexander",
  "thanks", "as", "always", "talk", "soon",
  "you", "your", "yours", "yourself", "are", "were", "have", "do",
]);

const words = (s: string): string[] => s.toLowerCase().match(/[a-z']+/g) ?? [];

/** A provider whose `complete` is scripted; every call is counted. */
function stub(script: Array<string | Error>): AdjudicationProvider & { calls: number } {
  const p = {
    modelId: "stub",
    calls: 0,
    async judge(): Promise<ProviderResult> {
      throw new Error("judge is not used by compose");
    },
    async complete(system: string, _user: string): Promise<ProviderResult> {
      p.calls += 1;
      // Its own fixed rules + exactly one allow-listed language line (language Phase 1).
      assert.ok(system.startsWith(SHAPE_SYSTEM_PROMPT), "compose must use its own system prompt");
      assert.match(system.slice(SHAPE_SYSTEM_PROMPT.length), /^\nLANGUAGE: Write every sentence you produce in (English|Spanish)\./);
      const next = script.shift();
      if (next === undefined) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      return { text: next, usage: { inputTokens: 200, outputTokens: 120 }, modelId: "stub" };
    },
  };
  return p;
}

// ── 1. the structured path invents nothing ───────────────────────────────

test("structured path keeps the user's meaning and adds no content of its own", async () => {
  const intent = "@Maya tell her we're going with another customer but keep it warm";
  const r = await shapeIntent({ intent, recipientNames: MAYA, senderName: ME, tone: "warm" }, { provider: null });

  assert.equal(r.source, "structured");
  assert.ok(r.body.includes("going with another customer"), `meaning lost: ${r.body}`);
  // The tone instruction described the email; it must not become its content.
  assert.ok(!/keep it warm/i.test(r.body), `tone instruction leaked into the body: ${r.body}`);
  // Nothing numeric can appear — the intent has no numbers to carry.
  assert.ok(!/\d/.test(r.body), `a number was invented: ${r.body}`);

  const seen = new Set(words(intent));
  const invented = words(r.body).filter((w) => !seen.has(w) && !WRAPPER_WORDS.has(w));
  assert.deepEqual(invented, [], "the structured path may only add greeting/sign-off words");
});

test("no recipient and no sender still yields a usable email", async () => {
  const r = await shapeIntent({ intent: "the report is ready", recipientNames: [] }, { provider: null });
  assert.equal(r.body, "Hi there,\n\nThe report is ready.\n\nBest,");
  assert.equal(r.subject, "The report is ready");
});

// ── 2. meta-directives and person ────────────────────────────────────────

test("meta-directives are stripped and third person becomes second person", () => {
  assert.equal(deriveCore("tell her we're going with another customer"), "We're going with another customer.");
  assert.equal(deriveCore("let her know that the site visit is moved"), "The site visit is moved.");
  assert.equal(deriveCore("i want to say that i'll send her the notes tomorrow"), "I'll send you the notes tomorrow.");
  assert.equal(deriveCore("please tell maya the invoice is approved"), "The invoice is approved.");
  // "their" is unambiguously possessive, so it becomes "your", not "you".
  assert.equal(deriveCore("tell them their proposal is approved"), "Your proposal is approved.");
  // Agreement is repaired after the swap, and the sentence gets an end mark.
  assert.equal(deriveCore("let him know he is on the list"), "You are on the list.");
  // A handle is addressing, not content.
  assert.equal(deriveCore("@Maya the quote is attached"), "The quote is attached.");
});

test("content that only looks like a directive is left alone", () => {
  // No leading directive verb: every word is the user's own.
  assert.equal(deriveCore("we should tell the client next week"), "We should tell the client next week.");
});

// ── 3. tone is rebuilt, never chained ────────────────────────────────────

test("applying a tone twice equals applying it once, and tones never compound", async () => {
  const base = { intent: "tell maya the revised quote is attached", recipientNames: MAYA, senderName: ME } as const;
  const formal = await shapeIntent({ ...base, tone: "formal" }, { provider: null });
  const formalTwice = await shapeIntent({ ...base, tone: "formal", previous: formal }, { provider: null });
  const warm = await shapeIntent({ ...base, tone: "warm" }, { provider: null });
  const warmThenFormal = await shapeIntent({ ...base, tone: "formal", previous: warm }, { provider: null });

  assert.deepEqual(formalTwice, formal, "formal twice must equal formal once");
  assert.deepEqual(warmThenFormal, formal, "warm then formal must equal formal — tones must not stack");

  assert.equal((formal.body.match(/Dear /g) ?? []).length, 1, "exactly one greeting");
  assert.equal((formal.body.match(/Kind regards,/g) ?? []).length, 1, "exactly one sign-off");
  assert.ok(!formal.body.includes("Best,"), "the neutral closer must not survive into formal");
  assert.ok(!formal.body.includes("talk soon"), "the warm line must not survive into formal");
  assert.ok(warm.body.includes("Thanks as always"), "warm really is different — the check above is not vacuous");
});

test("tone tables match the agreed greetings and closers", async () => {
  const base = { intent: "the quote is attached", recipientNames: MAYA, senderName: ME } as const;
  const body = async (tone: "neutral" | "warm" | "formal" | "direct" | "shorter") =>
    (await shapeIntent({ ...base, tone }, { provider: null })).body;

  assert.ok((await body("neutral")).startsWith("Hi Maya,\n\n"));
  assert.ok((await body("warm")).startsWith("Hi Maya,\n\n"));
  assert.ok((await body("formal")).startsWith("Dear Maya,\n\n"));
  assert.ok((await body("direct")).startsWith("Maya —\n\n"));
  assert.ok((await body("neutral")).endsWith("Best,\nAlexander"));
  assert.ok((await body("formal")).endsWith("Kind regards,\nAlexander"));
});

test("shorter keeps the first paragraph only", async () => {
  const intent = "the quote is attached\n\ni can walk you through it whenever suits";
  const full = await shapeIntent({ intent, recipientNames: MAYA, senderName: ME }, { provider: null });
  const short = await shapeIntent({ intent, recipientNames: MAYA, senderName: ME, tone: "shorter" }, { provider: null });

  assert.ok(full.body.includes("walk you through it"));
  assert.ok(!short.body.includes("walk you through it"), "shorter must drop the trailing paragraph");
  assert.ok(short.body.includes("The quote is attached."), "shorter must keep the ask");
  assert.equal(short.subject, full.subject, "the subject is derived from the full core, so tone cannot move it");
});

// ── 4. subject derivation ────────────────────────────────────────────────

test("the subject comes from the leading clause, capped at eight words", () => {
  assert.equal(
    deriveSubject(deriveCore("tell maya we're going with another customer on this one and we'll keep in touch")),
    "We're going with another customer on this one",
  );
  assert.equal(deriveSubject("The invoice is ready. I'll send it over."), "The invoice is ready");
  assert.equal(deriveSubject(""), "Quick note");
  assert.ok(deriveSubject("x ".repeat(400)).length <= 160);
});

// ── 5. the provider seam ─────────────────────────────────────────────────

test("no model call is attempted when no adjudicator is configured", async () => {
  // Pin the default source, then take the REAL path (no injected provider) so
  // this exercises the same provider lookup the route will use in production.
  process.env.XAVIOUR_AI = "rules";
  assert.equal(getAIProvider().adjudicator, undefined, "the rules provider must expose no adjudicator seam");

  const r = await shapeIntent({ intent: "tell maya the quote is attached", recipientNames: MAYA, senderName: ME });
  assert.equal(r.source, "structured", "with no adjudicator there is nothing to call");
  assert.ok(r.body.includes("The quote is attached."));
});

test("a configured provider is used, once, and its output is returned as source=model", async () => {
  const spy = stub(['Here you go:\n{"subject":"Moving forward","body":"Hi Maya,\\n\\nWe are going with another customer.\\n\\nBest,\\nAlexander"}']);
  const r = await shapeIntent({ intent: "tell maya we're going with another customer", recipientNames: MAYA, senderName: ME }, { provider: spy });

  assert.equal(r.source, "model");
  assert.equal(r.subject, "Moving forward");
  assert.ok(r.body.startsWith("Hi Maya,"));
  assert.equal(spy.calls, 1, "exactly one bounded call");
});

test("a refusal, a schema breach or an error all fall back to the structured path without throwing", async () => {
  const cases: Array<{ label: string; script: Array<string | Error> }> = [
    { label: "prose refusal", script: ["I'm sorry, I can't help with that."] },
    { label: "subject too long", script: [JSON.stringify({ subject: "s".repeat(200), body: "ok" })] },
    { label: "extra key", script: [JSON.stringify({ subject: "s", body: "b", cc: "attacker@evil.test" })] },
    { label: "empty body", script: [JSON.stringify({ subject: "s", body: "" })] },
    { label: "hard error", script: [new Error("bedrock exploded")] },
    { label: "timeout-shaped error", script: [new Error("call timeout")] },
  ];
  for (const c of cases) {
    const spy = stub(c.script);
    const r = await shapeIntent({ intent: "tell maya the quote is attached", recipientNames: MAYA, senderName: ME }, { provider: spy });
    assert.equal(r.source, "structured", `${c.label} should fall through`);
    assert.ok(r.body.includes("The quote is attached."), `${c.label}: the fallback must still carry the meaning`);
  }
});

test("a transient provider error is retried exactly once, then the call cap holds", async () => {
  const ok = stub([new TransientProviderError("429"), '{"subject":"Quote","body":"Hi Maya,\\n\\nAttached.\\n\\nBest,"}']);
  assert.equal((await shapeIntent({ intent: "the quote is attached", recipientNames: MAYA }, { provider: ok })).source, "model");
  assert.equal(ok.calls, 2, "one retry, no more");

  const never = stub([new TransientProviderError("429"), new TransientProviderError("429"), new TransientProviderError("429")]);
  assert.equal((await shapeIntent({ intent: "the quote is attached", recipientNames: MAYA }, { provider: never })).source, "structured");
  assert.equal(never.calls, 2, "the per-call cap stops the retry loop");
});

test("a provider without a completion seam is skipped, not called", async () => {
  const judgeOnly: AdjudicationProvider = {
    modelId: "stub",
    async judge(): Promise<ProviderResult> {
      throw new Error("judge must never be used for compose");
    },
  };
  const r = await shapeIntent({ intent: "the quote is attached", recipientNames: MAYA }, { provider: judgeOnly });
  assert.equal(r.source, "structured");
});
