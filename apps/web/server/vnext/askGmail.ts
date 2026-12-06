/**
 * Ask over Gmail (XAV-90, Option A, 22 Nov 2026): the two steps the page runs after Ask says "this is in Gmail".
 *   POST /api/vnext/ask/gmail { step: "search", question, q, broader? }  → the matches (no bodies) and which to read
 *   POST /api/vnext/ask/gmail { step: "answer", question, ids }          → the answer, written from at most three emails
 * Two requests, so the page can honestly show "searching" and then "reading" as each really happens.
 *
 * Gates, in this order, on BOTH steps (the page is never trusted to have checked):
 *   - the switch: XAVIOUR_VNEXT_ASK_GMAIL must be exactly "on" (off by default), and the user has the Brief page;
 *   - the user's own yes to the one-time notice (users.preferences.askGmail, this notice's version), read fresh;
 *   - for the answer: the user's daily model budget and the service-wide ceiling;
 *   - a small ceiling per user (12 steps a minute, one answer at a time), so a loop or a second tab cannot run up
 *     Gmail calls or start several paid answers before the first is counted.
 * What leaves the server: the three emails, masked (askGmailCore.masker), go to the Brief's model (Sonnet 5.5; Amazon Bedrock in the EU since XAV-102, the Anthropic API only if chosen) with the
 * question. What is kept: nothing of the search, the matches, the emails or the answer. One spend row (tokens, cost,
 * outcome) and one log line with counts. Nothing in Gmail is changed; every Gmail call here is a read.
 * The ids the page sends back for the answer step are read through the user's own account only, so a made-up id can
 * reach nothing but the user's own mail, and never more than three.
 */
import type { ModelBudget, ModelResult } from "../../../../vnext/src/shadow/modelRouter.ts";
import type { ModelUsageRow } from "../../../../vnext/src/shadow/store.ts";
import { contextFor, getBroker } from "../google/accountContext";
import { fetchMessageForReading } from "../google/gmail";
import { searchMail } from "../google/gmailSearch";
import type { AuthenticatedUser } from "../identity";
import { getVault } from "../vault";
import { defaultOrbitWiring } from "./ask";
import { answerInput, answerSystem, askGmailStateOf, cleanAnswer, cleanQuery, lastWord, masker, MAX_MATCHES, MAX_READ, pickToRead, type Match, type Person } from "./askGmailCore";
import { prefStored } from "./briefPrefs";
import { briefBackendFor, briefCostUsd, briefPageFor, briefProviderOf } from "./briefShadow";
import type { ApiResult } from "./composeSend";
import { needsReconnect } from "../google/reconnect";

type Env = Record<string, string | undefined>;
// MODEL_ID is only the label of a spend row written before any answer exists; an answered row carries the id the backend used.
const MODEL_ID = "claude-sonnet-5-5", PRICED_AS = "eu.anthropic.claude-sonnet-5-5";   // the budget's price table names the EU id; it is the dearer of the two, so a reservation errs safe
const MAX_OUT = 1500;

export const askGmailOn = (user: { tenantId: string; userId: string }, env: Env = process.env): boolean => env.XAVIOUR_VNEXT_ASK_GMAIL === "on" && briefPageFor(user, env);

export interface Mailbox { email: string; search(q: string): Promise<Match[]>; read(id: string): Promise<{ id: string; threadId: string; fromName: string; fromEmail: string; to: string[]; subject: string; at: string; body: string; labels: string[] } | null> }
export interface AskGmailDeps {
  env: Env; now: () => number;
  /** The stored answer to the notice, read fresh. A failure to read it means "not agreed". */
  stored(user: AuthenticatedUser): Promise<unknown>;
  /** The user's connected mailbox, or null when none is connected. */
  mailbox(user: AuthenticatedUser): Promise<Mailbox | null>;
  /** The user's budget for today, or null when no model may be used now (model off, ceiling reached). */
  budget(user: AuthenticatedUser): Promise<ModelBudget | null>;
  complete(system: string, user: string): Promise<ModelResult>;
  recordSpend(user: AuthenticatedUser, rows: ModelUsageRow[]): Promise<void>;
}
export const defaultAskGmailDeps = (): AskGmailDeps => ({
  env: process.env, now: Date.now,
  stored: (user) => prefStored(user, "askGmail"),
  mailbox: async (user) => {
    const vault = await getVault(), account = (await vault.listAccounts(user)).find((a) => !a.revokedAt && a.encryptedRefreshToken);
    if (!account) return null;
    const ctx = contextFor(await vault.requireOwnedAccount(user, account.id), await getBroker());
    return {
      email: account.email,
      search: (q) => searchMail(ctx, q, MAX_MATCHES, account.email),
      read: async (id) => { const m = await fetchMessageForReading(ctx, id, account.email); return m ? { id: m.id, threadId: m.threadId, fromName: m.from.name, fromEmail: m.from.email, to: [...m.to, ...m.cc], subject: m.subject, at: m.receivedAt, body: m.bodyText, labels: m.labelIds } : null; },
    };
  },
  budget: async (user) => (await defaultOrbitWiring().model(user).catch(() => null))?.budget ?? null,
  complete: async (system, user) => {
    const backend = await briefBackendFor();
    if (!backend) throw new Error("no key");
    return backend.complete({ modelClass: "strong", purpose: "ask.gmail", system, user, maxOutputTokens: MAX_OUT }, { effort: "medium" });
  },
  recordSpend: (user, rows) => defaultOrbitWiring().recordSpend(user, rows),
});

/** Per user, per process: the times of the last steps, and whether an answer is being written now. */
const g = globalThis as typeof globalThis & { __xaviourAskGmail?: Map<string, { at: number[]; answering: boolean }> };
const pace = (g.__xaviourAskGmail ??= new Map());
const PER_MINUTE = 12;
/** Tests: forget the pacing. */
export function resetAskGmailPace(): void { pace.clear(); }

const bad = (reason: string): ApiResult => ({ status: 400, body: { error: "invalid_request", reasons: [reason] } });
const gmailUrl = (email: string, threadId: string) => `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#all/${encodeURIComponent(threadId)}`;
const ID = /^[0-9a-f]{8,32}$/i;
const row = (outcome: string, r?: ModelResult, cost = 0): ModelUsageRow => ({ modelClass: "strong", modelId: r?.modelId ?? MODEL_ID, purpose: "ask.gmail", inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: cost, latencyMs: r?.latencyMs ?? 0, outcome });

/** Both steps behind the same gates. Never throws: a Gmail or model failure is an answer the page can show. */
export async function askGmailRoute(user: AuthenticatedUser, body: unknown, deps: AskGmailDeps = defaultAskGmailDeps()): Promise<ApiResult> {
  if (!askGmailOn(user, deps.env)) return { status: 404, body: { error: "not_found" } };
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const question = typeof b.question === "string" ? b.question.trim() : "";
  if (!question || question.length > 500) return bad("QUESTION");
  if (b.step !== "search" && b.step !== "answer") return bad("STEP");
  if (askGmailStateOf(await deps.stored(user).catch(() => null)) !== "on") return { status: 403, body: { error: "consent_required" } };
  const key = `${user.tenantId}|${user.userId}`, mine = pace.get(key) ?? { at: [], answering: false }, now = deps.now();
  if (!pace.has(key)) { if (pace.size >= 5000) pace.delete(pace.keys().next().value as string); pace.set(key, mine); }
  mine.at = mine.at.filter((t: number) => now - t < 60_000);
  const answering = b.step === "answer";
  if (mine.at.length >= PER_MINUTE || (answering && mine.answering)) return { status: 429, body: { error: "too_many" } };
  mine.at.push(now);
  if (answering) mine.answering = true;   // set before the first wait, so two requests arriving together cannot both pass
  try {
    const box = await deps.mailbox(user);
    if (!box) return { status: 409, body: { error: "not_connected", reconnectRequired: true } };
    return answering ? await answer(user, question, b, box, deps) : await search(question, b, box);
  } catch (e) {
    // An expired grant or a token Google refuses is the owner's to cure: 409, so the sheet says "reconnect", not "try again".
    if (needsReconnect(e)) return { status: 409, body: { error: "not_connected", reconnectRequired: true } };
    console.warn(`[vnext] ask gmail ${String(b.step)} failed (${e instanceof Error ? e.name : typeof e})`);
    return { status: 502, body: { error: "gmail_unavailable" } };
  } finally { if (answering) mine.answering = false; }
}

/** Step 1: search (the looser search only if the first finds nothing, then one single word if that finds nothing either), then choose what to read. No body is fetched. */
async function search(question: string, b: Record<string, unknown>, box: Mailbox): Promise<ApiResult> {
  const q = cleanQuery(typeof b.q === "string" ? b.q : ""), broader = cleanQuery(typeof b.broader === "string" ? b.broader : "");
  if (!q) return bad("QUERY");
  let used = q, matches = await box.search(q);
  if (!matches.length && broader && broader !== q) { used = broader; matches = await box.search(broader); }
  // Still nothing: one word cannot be missed for lacking another. At most three Gmail searches per question, no model.
  const one = matches.length ? "" : cleanQuery(lastWord(question, typeof b.q === "string" ? b.q : ""));
  if (one && one !== q && one !== broader) { used = one; matches = await box.search(one); }
  const read = new Set(pickToRead(question, used, matches).map((m) => m.id));
  console.log(`[vnext] ask gmail search: ${matches.length} matched, ${read.size} chosen${used === q ? "" : used === one ? " (one-word search)" : " (looser search)"}`);
  // The preview line is sent to the page only for the emails that will be read; the others show sender, subject and date.
  return { status: 200, body: { matched: matches.length, more: matches.length >= MAX_MATCHES,
    matches: matches.map((m) => ({ id: m.id, from: m.fromName || m.fromEmail, subject: m.subject, at: m.at, url: gmailUrl(box.email, m.threadId), ...(read.has(m.id) ? { read: true, line: m.snippet } : {}) })) } };
}

/** Step 2: read at most three emails in full, mask them, and let Sonnet 5.5 answer. Nothing read here is kept. */
async function answer(user: AuthenticatedUser, question: string, b: Record<string, unknown>, box: Mailbox, deps: AskGmailDeps): Promise<ApiResult> {
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x): x is string => typeof x === "string" && ID.test(x)))].slice(0, MAX_READ) : [];
  if (!ids.length) return bad("IDS");
  const budget = await deps.budget(user);
  if (!budget) return { status: 200, body: { text: "", limitation: "Xaviour cannot read emails for an answer right now. The emails that matched are listed below." } };
  // An email in Spam, Trash or Drafts is never read for an answer, whoever asks for its id (a search cannot return one).
  const mails = (await Promise.all(ids.map((id) => box.read(id)))).filter((m): m is NonNullable<typeof m> => m !== null && !m.labels.some((l) => l === "SPAM" || l === "TRASH" || l === "DRAFT"));
  if (!mails.length) return { status: 200, body: { text: "", limitation: "Those emails are no longer in your Gmail." } };
  const people: Person[] = mails.flatMap((m) => [{ name: m.fromName, email: m.fromEmail }, ...m.to.map((email) => ({ name: "", email }))]);
  const { hide, restore } = masker(people, box.email);
  const today = new Date(deps.now()).toISOString().slice(0, 10), system = answerSystem(today);
  const input = answerInput(hide(question), mails.map((m) => ({ from: hide(m.fromName || m.fromEmail), at: m.at, subject: hide(m.subject), body: hide(m.body) })));
  try { budget.reserve(PRICED_AS, system.length + input.length, MAX_OUT); }
  catch (e) { await deps.recordSpend(user, [row(`refused:${(e as Error).message}`)]).catch(() => {}); return { status: 200, body: { text: "", limitation: "Today's model budget is used up. The emails that matched are listed below; Xaviour can read them for you again tomorrow." } }; }
  let res: ModelResult;
  try { res = await deps.complete(system, input); }
  catch (e) {
    await deps.recordSpend(user, [row("failed")]).catch(() => {});
    console.warn(`[vnext] ask gmail answer failed (${e instanceof Error ? e.message.replace(/[^a-z0-9 _]/gi, "").slice(0, 40) : "error"})`);
    return { status: 200, body: { text: "", limitation: "The answer could not be written just now. The emails that matched are listed below." } };
  }
  const cost = briefCostUsd(res, "5m", briefProviderOf(deps.env));
  budget.settle(cost);   // the service-wide ceiling is told by recordSpend (spendGuard.saveSpend)
  await deps.recordSpend(user, [row("ok", res, cost)]).catch(() => {});
  const { text, used } = cleanAnswer(restore(res.text), mails.length);
  console.log(`[vnext] ask gmail answer: ${mails.length} read, ${used.length} cited`);
  return { status: 200, body: { text: text || "", ...(text ? {} : { limitation: "The model gave no usable answer." }),
    sources: mails.map((m, i) => ({ n: i + 1, id: m.id, from: m.fromName || m.fromEmail, subject: m.subject, at: m.at, url: gmailUrl(box.email, m.threadId), cited: used.includes(i + 1) })) } };
}
