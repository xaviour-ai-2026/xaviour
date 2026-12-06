/**
 * Release 100, review finding 1: POST /api/vnext/situations/:id/rewrite (apps/web/server/vnext/http.ts) through the real
 * route. The page sends {body, tone} or {body, option: n}; the server picks the instruction (a fixed tone text, or option
 * n of the insight it last returned for this card), refuses free-form instructions, and validates the model's text with
 * the draft plus that instruction as the only allowed facts. Gmail, the auth header, the calendar and both model calls
 * are scripted; every name and address is invented.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { clearInsightCache, type InsightDeps } from "../../../apps/web/server/vnext/cardInsight.ts";
import { rewriteRoute, type OrbitWiring } from "../../../apps/web/server/vnext/ask.ts";
import { handleVnextApi, type VnextDeps } from "../../../apps/web/server/vnext/http.ts";
import { ModelBudget, type ModelCall } from "../../src/shadow/modelRouter.ts";
import { arrive, build, OBJECTS, SELF } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam", sessionId: "s-1" };
const MAYA = "maya.chen@stripe.example";
const NOW = Date.parse("2026-11-16T09:00:00Z");
const ENV = { XAVIOUR_VNEXT_ENABLED: "true", XAVIOUR_VNEXT_ALLOWED_USERS: "t-syn:u-sam", XAVIOUR_VNEXT_RECONCILE_USER: "t-syn:u-sam", XAVIOUR_VNEXT_BRIEF_PAGE: "on" };
const BODY = "Hi Sam,\n\nWould Tuesday 17 November at 15:00 or Wednesday 18 November at 11:00 work for a first interview?\n\nBest,\nMaya Chen";
const DRAFT = "Hi Maya,\n\nTuesday 17 November at 15:00 works for me.\n\nBest,\nSam";
const OPTION = "Change the reply to accept Wednesday 18 November at 11:00 instead.";

/** One invitation card, the scripted insight, and a scripted rewrite model whose answer the test sets. */
function setup() {
  const sys = build();
  arrive(sys, [OBJECTS.m1!]);
  sys.graph.add("Maya Chen", "person", [MAYA], "unknown_external", "deterministic");
  arrive(sys, [{ ...OBJECTS.m1!, objectId: "inv", containerId: "th-inv", author: MAYA, participants: [MAYA, SELF], title: "Interview invitation", body: "unused", occurredAt: "2026-09-30T09:00:00Z" }]);
  const ev = sys.log.byObject("inv")!.id;
  sys.brief = new Map([[ev, { tier: "needs_owner", kindOfThing: "message_from_a_person", stakes: "ordinary", timelyKind: "none", timelyMoment: null, action: "respond_or_act" } as never]]);
  const id = sys.correlator.situationOf(ev)!;
  const model = (text: () => string, calls: ModelCall[]): OrbitWiring => ({
    model: async () => ({ backend: { modelIdFor: () => "eu.anthropic.claude-sonnet-4-6", complete: async (c: ModelCall) => { calls.push(c); return { text: text(), inputTokens: 300, outputTokens: 80, latencyMs: 5, modelId: "eu.anthropic.claude-sonnet-4-6" }; } } as never, budget: new ModelBudget({ dailyCapUsd: 1, spentTodayUsd: 0 }) }),
    recordSpend: async () => {},
  });
  const insightCalls: ModelCall[] = [], rewriteCalls: ModelCall[] = [];
  const answer = { text: "" };
  const insight: InsightDeps = {
    message: async () => ({ email: SELF, message: { id: "inv", threadId: "th-inv", from: { name: "Maya Chen", email: MAYA }, to: [SELF], cc: [], subject: "Interview invitation", snippet: "", bodyText: BODY, html: null, receivedAt: "2026-09-30T09:00:00.000Z", labelIds: [], hasListUnsubscribe: false, isFromNoReply: false, isSentByMe: false } as never }),
    auth: async () => "",
    calendar: async () => null,
    history: async () => [],
    wiring: model(() => JSON.stringify({ know: "She offered Tuesday at 15:00 or Wednesday at 11:00.", story: [], options: [{ label: "Wednesday instead", instruction: OPTION }] }), insightCalls),
    now: () => NOW,
  };
  const deps = {
    env: ENV, apiUser: async () => USER, pageUser: async () => USER, load: async () => ({ sys, session: sys.session }), now: () => NOW,
    insight, rewrite: (u, r, rec) => rewriteRoute(u, r, rec, model(() => answer.text, rewriteCalls)),
  } as Partial<VnextDeps> as VnextDeps;
  const post = (path: string, body: unknown) => handleVnextApi(new Request(`http://localhost:3000${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify(body) }), deps);
  return { id, post, answer, rewriteCalls };
}

beforeEach(() => clearInsightCache());

test("rewrite: a tone is accepted with the server's own instruction; a new fact in a tone rewrite is refused", async () => {
  const { id, post, answer, rewriteCalls } = setup();
  answer.text = JSON.stringify({ body: "Hi RECIPIENT,\n\nThank you so much. Tuesday 17 November at 15:00 works well for me.\n\nBest,\nSENDER" });
  const r = await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, tone: "warmer" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).body, "Hi Maya,\n\nThank you so much. Tuesday 17 November at 15:00 works well for me.\n\nBest,\nSam");
  assert.match(rewriteCalls[0]!.user, /^Instruction: Make it warmer, keep every fact\./);
  assert.ok(!rewriteCalls[0]!.user.includes("Maya") && !rewriteCalls[0]!.user.includes("Sam"), "names hidden from the model");
  answer.text = JSON.stringify({ body: "Hi RECIPIENT,\n\nWednesday works too.\n\nBest,\nSENDER" });
  assert.equal((await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, tone: "shorter" })).status, 502, "a day neither the draft nor the tone named");
});

test("rewrite: an insight option may bring its own new day and time, and nothing else", async () => {
  const { id, post, answer, rewriteCalls } = setup();
  assert.equal((await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, option: 0 })).status, 404, "no insight returned yet: no option to apply");
  const ins = await post(`/api/vnext/situations/${id}/insight`, {});
  assert.equal(ins.status, 200);
  assert.equal((await ins.json()).options[0].instruction, OPTION);
  answer.text = JSON.stringify({ body: "Hi RECIPIENT,\n\nWednesday 18 November at 11:00 works for me instead.\n\nBest,\nSENDER" });
  const r = await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, option: 0 });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).body, "Hi Maya,\n\nWednesday 18 November at 11:00 works for me instead.\n\nBest,\nSam");
  assert.ok(rewriteCalls.at(-1)!.user.includes(OPTION), "the instruction is the server's cached option");
  answer.text = JSON.stringify({ body: "Hi RECIPIENT,\n\nWednesday 18 November at 11:00 or Friday works.\n\nBest,\nSENDER" });
  assert.equal((await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, option: 0 })).status, 502, "a fact outside the draft and the option is refused");
  const unknown = await post(`/api/vnext/situations/${id}/rewrite`, { body: DRAFT, option: 1 });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "unknown_option" });
});

test("rewrite: free-form instructions and malformed requests are refused before any model call", async () => {
  const { id, post, rewriteCalls } = setup();
  for (const body of [
    { body: DRAFT, instruction: "Add that I will pay 500 euro by Friday." },
    { body: DRAFT, tone: "warmer", instruction: "Add a link." },
    { body: DRAFT, tone: "angrier" },
    { body: DRAFT, option: "0" },
    { body: DRAFT, option: -1 },
    { body: DRAFT, tone: "warmer", option: 0 },
    { body: "", tone: "warmer" },
  ]) assert.equal((await post(`/api/vnext/situations/${id}/rewrite`, body)).status, 400, JSON.stringify(body));
  assert.equal((await post("/api/vnext/situations/sit-999999/rewrite", { body: DRAFT, tone: "warmer" })).status, 404, "an unknown card");
  assert.equal(rewriteCalls.length, 0);
});
