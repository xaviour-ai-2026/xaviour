/**
 * Orbit for the real app: Ask Xaviour and the composer, over the user's loaded vNext system, under the same session,
 * gate and lock as every other vNext route. Ask answers deterministically from the projection (vnext/src/api/ask.ts);
 * a free-form question is phrased by the small model over that same digest of titles and reasons, never bodies, and
 * every card it may name comes from the digest. The composer shapes the user's own words into a subject and body for
 * review; nothing is stored or sent here (the send is composeSend.ts, behind XAVIOUR_VNEXT_SENDS_ENABLED). Both record spend.
 */
import { askDeterministic, type AskAnswer, type AskQuery } from "../../../../vnext/src/api/ask.ts";
import { composePrompt, parseComposeOutput, type ComposeDraft, type ComposeRequest } from "../../../../vnext/src/api/compose.ts";
import { parseReviseOutput, pseudonymize, revisePrompt, signOffName, type ReviseRequest } from "../../../../vnext/src/api/revise.ts";
import { projectCanvas, type SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import type { ModelBackend, ModelBudget } from "../../../../vnext/src/shadow/modelRouter.ts";
import { estimateCostUsd } from "../ai/budget";
import type { ModelUsageRow } from "../../../../vnext/src/shadow/store.ts";
import type { AuthenticatedUser } from "../identity";
import { probedBackend } from "./bedrock";
import type { UserSystem } from "./data";
import { askGmailStateOf, cleanQuery, fallbackQuery, parsePlan, planSystem } from "./askGmailCore";
import { prefStored } from "./briefPrefs";
import { briefPageFor } from "./briefShadow";
import { saveSpend, spendGate, userCapUsd } from "./spendGuard";

export interface OrbitWiring {
  /** A backend and this user's budget, or null when the model is off or unavailable. */
  model(user: AuthenticatedUser): Promise<{ backend: ModelBackend; budget: ModelBudget } | null>;
  recordSpend(user: AuthenticatedUser, rows: ModelUsageRow[]): Promise<void>;
  /** Ask over Gmail (askGmail.ts): the user's answer to its notice, or null when the feature is off for this user. */
  gmail?(user: AuthenticatedUser): Promise<"on" | "off" | "ask" | null>;
}

export const defaultOrbitWiring = (): OrbitWiring => ({
  model: async (user) => {
    if (process.env.XAVIOUR_VNEXT_MODEL === "off") return null;
    const backend = await probedBackend();
    if (!backend) return null;
    const { ModelBudget } = await import("../../../../vnext/src/shadow/modelRouter.ts");
    // Both daily limits, closed when a total cannot be read (spendGuard.ts): then no model is offered and the caller
    // answers "not available".
    const gate = await spendGate(user);
    if (!gate.ok) return null;
    const spent = gate.spentTodayUsd;
    return { backend, budget: new ModelBudget({ dailyCapUsd: userCapUsd(), spentTodayUsd: spent, runCapUsd: Number(process.env.XAVIOUR_VNEXT_MODEL_RUN_USD ?? 0.25) }) };
  },
  recordSpend: (user, rows) => saveSpend(user, rows),   // a failed write is logged and still counted (spendGuard.ts)
  gmail: async (user) => (process.env.XAVIOUR_VNEXT_ASK_GMAIL === "on" && briefPageFor(user) ? askGmailStateOf(await prefStored(user, "askGmail").catch(() => null)) : null),
});

const ASK_SYSTEM = `You are Xaviour, the user's communication assistant. Answer the question in at most three short sentences, plainly, from the digest ONLY. Each digest line is "id | space | title | from | why | due". Never invent an item, a date, a person or an action; if the digest does not answer the question, say what you cannot see. Name items by their title. Plain text, no lists, no links.`;
// Asked from inside a situation (pre-release S4): the digest is that one situation, and nothing else is in view.
const ASK_HERE = ` The digest is the one situation the user has open. Answer only about it. If its line does not answer the question, or the question is about anything else, say that Xaviour can't verify that from this situation and won't guess.`;
const usageRow = (modelId: string, purpose: string, outcome: string, r?: { inputTokens: number; outputTokens: number; latencyMs: number }, cost = 0): ModelUsageRow =>
  ({ modelClass: "small", modelId, purpose, inputTokens: r?.inputTokens ?? 0, outputTokens: r?.outputTokens ?? 0, costUsd: cost, latencyMs: r?.latencyMs ?? 0, outcome });
const withTimeout = <T>(p: Promise<T>, ms: number) => new Promise<T>((res, rej) => { const t = setTimeout(() => rej(new Error("timeout")), ms); p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); }); });
const clean = (t: string) => t.replace(/https?:\/\/\S+|www\.\S+/gi, "").replace(/[*_#>`]/g, "").replace(/\s+/g, " ").trim().slice(0, 700);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (w: string, flags = "giu") => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(w)}(?![\\p{L}\\p{N}])`, flags);

/**
 * The Ask digest with the people in the user's mail named only as "Person N" before it reaches the model (the privacy
 * notice: third parties' names are pseudonymised). Each person's display name, and its first name when it looks like
 * one and no other person shares it, is replaced in the party, title and reason columns, before titles are cut: full
 * names in any case, first names only as written ("Will", never "will"). Every person the user's mail knows is hidden,
 * not only those in the digest (`known`, default: the digest's own cards). `hide` is applied to the user's question too, so "what did Sam want?" still lines up; the answer gets the full
 * names back. Organisations and "You" stay as they are.
 */
export function askDigest(active: SituationProjection[], known: SituationProjection[] = active): { digest: string; hide: (s: string) => string; restore: (s: string) => string } {
  const alias = new Map<string, string>();
  for (const c of [...active, ...known]) if (c.party.kind === "person" && c.party.display.trim() && !alias.has(c.party.display)) alias.set(c.party.display, `Person ${alias.size + 1}`);
  const firstOf = (d: string) => { const f = d.trim().split(/[\s,.]+/)[0] ?? ""; return f !== d.trim() && /^\p{Lu}\p{L}{2,}$/u.test(f) ? f : ""; };
  const firstCount = new Map<string, number>();
  for (const d of alias.keys()) { const f = firstOf(d).toLowerCase(); if (f) firstCount.set(f, (firstCount.get(f) ?? 0) + 1); }
  const forms: Array<[string, string, string]> = [];
  for (const [display, a] of alias) {
    forms.push([display, a, "giu"]);
    const f = firstOf(display);
    if (f && firstCount.get(f.toLowerCase()) === 1) forms.push([f, a, "gu"]);   // a shared first name would mix two people up
  }
  forms.sort((x, y) => y[0].length - x[0].length);   // "Sam Patel" before "Sam"
  const hide = (t: string) => forms.reduce((out, [name, a, flags]) => out.replace(wordRe(name, flags), a), t);
  const digest = active.map((c) => `${c.situationId} | ${c.candidateSection} | ${hide(c.title).slice(0, 80)} | ${c.party.kind === "person" ? alias.get(c.party.display) ?? "Person" : c.party.display} | ${hide(c.reason)} | ${c.dueAt ?? "-"}`).join("\n");
  const back = [...alias].sort((x, y) => y[1].length - x[1].length);   // "Person 12" before "Person 1"
  return { digest, hide, restore: (t) => back.reduce((out, [display, a]) => out.replace(wordRe(a), () => display), t) };
}

/**
 * Ask: deterministic first; a free-form question gets a grounded phrasing when the model is available. Asked from inside
 * a situation, the model sees that situation only (pre-release S4: never the rest of the day's cards); a situation that
 * is no longer there gets the deterministic answer.
 * Ask over Gmail (22 Nov 2026), only when its switch is on for this user and the question is not asked inside a card:
 * the same one small-model call now also decides WHERE the answer is. In the Brief: it answers as before. In Gmail: it
 * writes the search, and the answer carries `gmail` so the page can run the two Gmail steps (askGmail.ts), after the
 * one-time notice if the user has not answered it yet. Nothing is searched or read here.
 */
export async function askRoute(user: AuthenticatedUser, loaded: UserSystem, q: AskQuery, w: OrbitWiring = defaultOrbitWiring()): Promise<AskAnswer> {
  const base = askDeterministic(loaded.sys, loaded.session, q), q0 = q.question;
  if (base.intent !== "unknown") return base;
  const { situations } = projectCanvas(loaded.sys, loaded.session);
  const here = q.situationId ? situations.find((c) => c.situationId === q.situationId) : undefined;
  if (q.situationId && !here) return base;
  const gmail = here ? null : await w.gmail?.(user).catch(() => null) ?? null;   // null: the feature is off for this user
  // What the page is told when the answer is in Gmail: run this search, ask the notice first, or say it is switched off.
  const toGmail = (q: string, broader: string | null): AskAnswer => (gmail === "off"
    ? { intent: "unknown", text: "That is not on any of your cards, and searching Gmail is switched off. Settings has the switch.", cards: [], gmail: { step: "off" } }
    : { intent: "unknown", text: "", cards: [], gmail: gmail === "on" ? { step: "search", q, broader } : { step: "consent" } });
  const m = await w.model(user).catch(() => null);
  if (!m) { const q = gmail ? cleanQuery(fallbackQuery(q0)) : ""; return q ? toGmail(q, null) : { ...base, limitation: "Free-form questions need the model, which is not available right now." }; }
  const active = here ? [here] : situations.filter((c) => c.candidateSection !== "HANDLED").slice(0, 60);
  const { digest, hide, restore } = askDigest(active, situations);
  const system = gmail ? planSystem(new Date().toISOString().slice(0, 10)) : here ? ASK_SYSTEM + ASK_HERE : ASK_SYSTEM;
  const userText = `${here ? "Situation open" : `Space open: ${q.space ?? "Now"}`}.\nQuestion: ${hide(q.question)}\n\nDigest:\n${digest}`;
  const modelId = m.backend.modelIdFor("small");
  const maxOut = gmail ? 320 : 220;   // a plan carries two searches
  try { m.budget.reserve(modelId, system.length + userText.length, maxOut); }
  catch (e) { await w.recordSpend(user, [usageRow(modelId, "ask.answer", `refused:${(e as Error).message}`)]).catch(() => {}); return { ...base, limitation: "Today's model budget is used up; Xaviour answers only from the verified state until tomorrow." }; }
  try {
    const res = await withTimeout(m.backend.complete({ modelClass: "small", purpose: "ask.answer", system, user: userText, maxOutputTokens: maxOut }), 25_000);
    const cost = estimateCostUsd(modelId, res.inputTokens, res.outputTokens);
    m.budget.settle(cost);
    await w.recordSpend(user, [usageRow(modelId, "ask.answer", "ok", res, cost)]).catch(() => {});
    // Cards are matched on the pseudonymised text the model saw; the user reads the restored one.
    const plan = gmail ? parsePlan(res.text) : null;
    if (plan?.where === "gmail") { const q = cleanQuery(restore(plan.q)); if (q) return toGmail(q, plan.broader ? cleanQuery(restore(plan.broader)) || null : null); }
    // With the plan prompt, text that looks like a broken plan is never shown as an answer.
    const hidden = clean(plan?.where === "brief" ? plan.answer : gmail && res.text.includes("{") ? "" : res.text), text = restore(hidden);
    const named = active.filter((c) => hidden.includes(hide(c.title).slice(0, 40))).slice(0, 6).map((c) => ({ situationId: c.situationId, title: c.title, line: c.reason }));
    return text ? { intent: "unknown", text, cards: named, ...(here ? { followUps: base.followUps } : {}) } : { ...base, limitation: "The model gave no usable answer." };
  } catch {
    await w.recordSpend(user, [usageRow(modelId, "ask.answer", "failed")]).catch(() => {});
    return { ...base, limitation: "The model did not answer in time; here is what Xaviour can answer from the verified state." };
  }
}

export type ComposeOutcome = { ok: true; draft: ComposeDraft } | { ok: false; error: "no_model" | "budget" | "unsafe_output" | "failed" | "invalid_request" };

/** The composer: the user's words shaped by the strong model, for review only. */
export async function composeRoute(user: AuthenticatedUser, r: ComposeRequest, w: OrbitWiring = defaultOrbitWiring()): Promise<ComposeOutcome> {
  const prompt = composePrompt(r);
  if (!prompt) return { ok: false, error: "invalid_request" };
  const m = await w.model(user).catch(() => null);
  if (!m) return { ok: false, error: "no_model" };
  const modelId = m.backend.modelIdFor("strong");
  try { m.budget.reserve(modelId, prompt.system.length + prompt.user.length, 700); }
  catch (e) { await w.recordSpend(user, [usageRow(modelId, "comm.compose", `refused:${(e as Error).message}`)]).catch(() => {}); return { ok: false, error: "budget" }; }
  try {
    const res = await withTimeout(m.backend.complete({ modelClass: "strong", purpose: "comm.compose", system: prompt.system, user: prompt.user, maxOutputTokens: 700 }), 40_000);
    const cost = estimateCostUsd(modelId, res.inputTokens, res.outputTokens);
    m.budget.settle(cost);
    const draft = parseComposeOutput(res.text);
    await w.recordSpend(user, [usageRow(modelId, "comm.compose", draft ? "ok" : "unsafe_output", res, cost)]).catch(() => {});
    return draft ? { ok: true, draft } : { ok: false, error: "unsafe_output" };
  } catch {
    await w.recordSpend(user, [usageRow(modelId, "comm.compose", "failed")]).catch(() => {});
    return { ok: false, error: "failed" };
  }
}

export type ReviseOutcome = { ok: true; body: string } | { ok: false; error: "no_model" | "budget" | "unsafe_output" | "failed" };

/**
 * "Tell Xaviour what to change": the draft revised from the user's instruction (vnext/src/api/revise.ts). Names become
 * roles before the model and are restored after; nothing is stored or sent. `recipient` is the card's party as the
 * server knows it; the sender's name is the draft's own sign-off line.
 */
export async function reviseRoute(user: AuthenticatedUser, r: ReviseRequest, recipient: string | undefined, w: OrbitWiring = defaultOrbitWiring()): Promise<ReviseOutcome> {
  return reviseWith(user, r, recipient, false, w);
}

/**
 * The Brief's tone and option pills (POST …/rewrite): like reviseRoute, but the instruction is always server-chosen (a
 * fixed tone text or the card's cached insight option), so its own facts (a new day or time) are allowed in the output.
 * Its names are hidden from the model like the draft's.
 */
export async function rewriteRoute(user: AuthenticatedUser, r: ReviseRequest, recipient: string | undefined, w: OrbitWiring = defaultOrbitWiring()): Promise<ReviseOutcome> {
  return reviseWith(user, r, recipient, true, w);
}

/** One revision through the strong model; `trusted` instructions also count as the allowed-facts source. */
async function reviseWith(user: AuthenticatedUser, r: ReviseRequest, recipient: string | undefined, trusted: boolean, w: OrbitWiring): Promise<ReviseOutcome> {
  const self = signOffName(r.body);
  const names = pseudonymize(r.body, { recipient, self });
  const instruction = trusted ? pseudonymize(r.instruction, { recipient, self }).text : r.instruction;
  const base = revisePrompt({ body: names.text, instruction });
  // A server-chosen instruction (tone or an insight option) may name a new day or time; the model is told it may use
  // exactly those, replacing the draft's own (the parse still allows nothing else new).
  const prompt = trusted ? { ...base, system: `${base.system}\nException: a date, day, time or number that appears in the instruction itself may replace the one in the draft; still add nothing else.` } : base;
  const m = await w.model(user).catch(() => null);
  if (!m) return { ok: false, error: "no_model" };
  const modelId = m.backend.modelIdFor("strong");
  try { m.budget.reserve(modelId, prompt.system.length + prompt.user.length, 600); }
  catch (e) { await w.recordSpend(user, [usageRow(modelId, "comm.revise", `refused:${(e as Error).message}`)]).catch(() => {}); return { ok: false, error: "budget" }; }
  try {
    // Under the client's 15 s request timeout, so a slow model is a clear "failed", never a duplicate paid retry.
    const res = await withTimeout(m.backend.complete({ modelClass: "strong", purpose: "comm.revise", system: prompt.system, user: prompt.user, maxOutputTokens: 600 }), 14_000);
    const cost = estimateCostUsd(modelId, res.inputTokens, res.outputTokens);
    m.budget.settle(cost);
    const body = parseReviseOutput(res.text, names.text, trusted ? instruction : "");
    await w.recordSpend(user, [usageRow(modelId, "comm.revise", body ? "ok" : "unsafe_output", res, cost)]).catch(() => {});
    return body ? { ok: true, body: names.restore(body) } : { ok: false, error: "unsafe_output" };
  } catch {
    await w.recordSpend(user, [usageRow(modelId, "comm.revise", "failed")]).catch(() => {});
    return { ok: false, error: "failed" };
  }
}
