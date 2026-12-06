/**
 * Brief shadow for the pilot owner (Brief wiring, phase 1, 16 Nov 2026).
 * What it does: while ingest reads a message body for evidence, the same pseudonymized text is also read once by
 * Claude Sonnet 5.5 (medium effort; on Amazon Bedrock since XAV-102, see briefProviderOf below) with the Brief's prompt, and the closed codes of that reading
 * are stored (migration 0024). Nothing the user sees depends on it: it exists to measure the new reading on live mail
 * (how often "needs you" and "Check this" fire per week) before anything is shown.
 * On only when ALL hold: the user is the one XAVIOUR_VNEXT_RECONCILE_USER pair, XAVIOUR_VNEXT_BRIEF_SHADOW is exactly
 * "on", and a key is reachable. Unset any one of them and the shadow is off; no rollback of code or data is needed.
 * The key follows the application's rule that no credential ever appears in a task definition: the task definition
 * names the secret (XAVIOUR_ANTHROPIC_SECRET_ID) and the task role reads it at run time, once per process, the same
 * way the OpenAI and Fish keys are read. ANTHROPIC_API_KEY in the environment is honoured for local runs only.
 * Budget: it counts against the same per-user daily cap as the other model calls and stops for the day when the cap
 * is reached. Cost is estimated at the full input price (cached input is cheaper), so the estimate errs high.
 * Content rule: only closed codes, ISO dates and booleans leave this module; the model's free-text fields are dropped.
 */
import type { BriefShadowReading } from "../../../../vnext/src/state/ingest.ts";
import { briefUser } from "./gate";
import { noteSpend } from "./spendCeiling";
import type { BriefCache } from "./briefReading";
import { userCapUsd } from "./spendGuard";
import type { BriefBackend } from "./briefBedrock";

type Env = Record<string, string | undefined>;
/**
 * Who reads for the Brief and Ask (XAV-102, 6 Dec 2026). "bedrock" (the default, and the managed service): Claude
 * Sonnet 5.5 on Amazon Bedrock's EU inference profile with the process's AWS credentials, no key. "anthropic": the
 * direct Anthropic API with ANTHROPIC_API_KEY (or the secret named by XAVIOUR_ANTHROPIC_SECRET_ID), for a self-hoster
 * without AWS. Set with XAVIOUR_VNEXT_BRIEF_PROVIDER; anything else is the default.
 */
export type BriefProvider = "bedrock" | "anthropic";
export const briefProviderOf = (env: Env = process.env): BriefProvider => (env.XAVIOUR_VNEXT_BRIEF_PROVIDER?.trim() === "anthropic" ? "anthropic" : "bedrock");
/** Sonnet 5.5 price per token (USD). Anthropic API: 2 per million in, 10 out. Bedrock EU profile: 2.2 and 11 (the
 *  same figures as the budget's price table, server/ai/budget.ts). */
const PRICES: Record<BriefProvider, { input: number; output: number }> = { anthropic: { input: 2e-6, output: 10e-6 }, bedrock: { input: 2.2e-6, output: 11e-6 } };
/** Anthropic's prompt-cache rates for Sonnet 5.5, as multiples of the input price (docs checked 21 Nov 2026):
 *  a cache read 0.05x, a five-minute write 1.25x, a one-hour write 2x. Bedrock is ASSUMED to use the same multiples
 *  (not checked against an AWS bill yet); the cached part is a small share of a reading's cost either way. */
const CACHE = { read: 0.05, write5m: 1.25, write1h: 2 };
/** Which cache the reading asks for: XAVIOUR_VNEXT_BRIEF_CACHE = 5m (default) | 1h | off. Anything else is the default. */
export const briefCacheOf = (env: Env): BriefCache => (env.XAVIOUR_VNEXT_BRIEF_CACHE === "1h" ? "1h" : env.XAVIOUR_VNEXT_BRIEF_CACHE === "off" ? "off" : "5m");
/**
 * Pure: what one reading cost. The cached part of the prompt is priced at its own rate (it used to be counted at the
 * full input price, which overstated a cache hit and understated a cache write). Tokens outside the cache pay 1x.
 */
export function briefCostUsd(r: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }, cache: BriefCache, provider: BriefProvider = briefProviderOf()): number {
  const PRICE = PRICES[provider];
  const read = Math.max(0, r.cacheReadTokens ?? 0), wrote = Math.max(0, r.cacheWriteTokens ?? 0), plain = Math.max(0, r.inputTokens - read - wrote);
  return (plain + read * CACHE.read + wrote * (cache === "1h" ? CACHE.write1h : CACHE.write5m)) * PRICE.input + r.outputTokens * PRICE.output;
}
/** A generous price for one reading that has started and not yet reported its tokens (a real one is about 1-1.5 cents). */
const EST_USD = 0.03;

/**
 * Brief island (phase 4): the time-bound items and the "unexpected code or login alert" raise, for the pilot owner only.
 * Its own switch, XAVIOUR_VNEXT_BRIEF_ISLAND=on, separate from the shadow: the shadow only measures, the island changes
 * what the owner sees in the Dock (Live Now items, and a security notice that would have been quiet).
 */
export function islandFor(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  return briefUser(user, env) && env.XAVIOUR_VNEXT_BRIEF_ISLAND === "on";
}

/**
 * Phase 6: the Brief page replaces the Dock page for the pilot owner. Its own switch, XAVIOUR_VNEXT_BRIEF_PAGE=on.
 * /dock?classic=1 still opens the Calm Dock, so nothing is lost while the page is judged.
 */
export function briefPageFor(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  return briefUser(user, env) && env.XAVIOUR_VNEXT_BRIEF_PAGE === "on";
}

export function briefShadowOn(user: { tenantId: string; userId: string }, env: Env = process.env): boolean {
  // Bedrock needs no key (the process's AWS credentials); the Anthropic API needs one to be reachable.
  return briefUser(user, env) && env.XAVIOUR_VNEXT_BRIEF_SHADOW === "on" && (briefProviderOf(env) === "bedrock" || Boolean(env.ANTHROPIC_API_KEY || env.XAVIOUR_ANTHROPIC_SECRET_ID?.trim()));
}

/** One read of the secret per process. A failure is remembered too: the shadow stays off until the task restarts. */
let keyFromSecret: Promise<string | null> | null = null;
async function anthropicKey(env: Env): Promise<string | null> {
  if (env.ANTHROPIC_API_KEY) return env.ANTHROPIC_API_KEY;
  const id = env.XAVIOUR_ANTHROPIC_SECRET_ID?.trim();
  if (!id) return null;
  keyFromSecret ??= (async () => {
    try {
      const { GetSecretValueCommand, SecretsManagerClient } = await import("@aws-sdk/client-secrets-manager");
      const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: id }));
      return out.SecretString?.trim() || null;
    } catch (e) {
      // Only the error's class is logged: nothing about the secret is needed to know the shadow is off.
      console.warn(`[vnext] brief shadow off: the key could not be read (${(e as Error).name})`);
      return null;
    }
  })();
  return keyFromSecret;
}

/** The model client for the Brief's reading and for Ask over Gmail (which has its own switch and agreement): Bedrock
 *  by default; the Anthropic API when chosen, or null when its key cannot be read (one read per process). */
export async function briefBackendFor(env: Env = process.env): Promise<BriefBackend | null> {
  if (briefProviderOf(env) === "bedrock") return bedrockBackend();
  const key = await anthropicKey(env);
  if (!key) return null;
  return new (await import("../../../../vnext/src/brief/anthropicBackend.ts")).AnthropicBackend({ ANTHROPIC_API_KEY: key });
}
/** One Bedrock client per process (it holds no secret; credentials come from the process's AWS chain at call time). */
let bedrock: Promise<BriefBackend> | null = null;
function bedrockBackend(): Promise<BriefBackend> {
  return (bedrock ??= import("./briefBedrock").then((m) => new m.BedrockBriefBackend()));
}

export async function briefShadowFor(user: { tenantId: string; userId: string }, spentTodayUsd: number, env: Env = process.env, allowed: () => Promise<boolean> = async () => true, onSpend?: (usd: number) => void): Promise<((m: { receivedOn: string; subject: string; text: string }) => Promise<BriefShadowReading | null>) | undefined> {
  if (!briefShadowOn(user, env)) return undefined;
  const { BRIEF_PROMPT_VERSION, briefInput, readForBrief, storableReading } = await import("./briefReading");
  const backend = await briefBackendFor(env);
  if (!backend) return undefined;
  const provider = briefProviderOf(env);
  const cap = userCapUsd(env), cache = briefCacheOf(env);
  let spent = spentTodayUsd, underWay = 0;
  return async (m) => {
    // Release 113: readings may run a few at a time, so the ones under way are counted at a generous estimate each;
    // the day's budget cannot be overrun by several starting at once. Used up: skip, never borrow.
    if (spent + underWay * EST_USD >= cap) return null;
    underWay++;
    try {
    // Release 112: the user's agreement and the service-wide ceiling are asked again before every message (both are
    // cached for a minute), so a withdrawal or the ceiling stops a run that is already under way.
    if (!(await allowed().catch(() => false))) return null;
    // The sender is not named separately: the text is pseudonymized upstream and the body carries the organisation.
    const r = await readForBrief(backend, briefInput({ receivedOn: m.receivedOn, sender: "the sender named in the message", subject: m.subject, body: m.text }), cache);
    const costUsd = briefCostUsd(r, cache, provider);
    spent += costUsd; noteSpend(costUsd); onSpend?.(costUsd);   // the service-wide ceiling sees it at once (spendCeiling.ts); the run keeps its own sum (ingest.ts)
    return { reading: storableReading(r.reading), promptVersion: BRIEF_PROMPT_VERSION, usage: { modelClass: "strong", modelId: backend.modelIdFor("strong"), purpose: "brief_reading", inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd, latencyMs: r.latencyMs,
      // The stored outcome says what the cache did for this reading, so the hit rate can be read from the spend table.
      outcome: r.cacheReadTokens > 0 ? "ok:cache_read" : r.cacheWriteTokens > 0 ? "ok:cache_write" : "ok" } };
    } finally { underWay--; }
  };
}
