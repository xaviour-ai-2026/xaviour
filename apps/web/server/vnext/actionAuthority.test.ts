/**
 * vNext action authority over the EXISTING action engine (server/vnext/engineSendPort.ts + vnext/src/api/sendPort.ts).
 * On the synthetic demo (invented people), whose "Data residency" card carries a real prepared reply. The engine is a
 * recording fake with the real engine's signatures, so every call vNext makes into it is asserted.
 * Proves: a client cannot invent or reshape an action (nothing reaches the engine); a valid approval is exactly
 * CREATE_DRAFT -> SEND_EMAIL(draft revision) -> explicit confirmation -> execute, as the user, with server-derived keys;
 * the exact edited version is what is sent; an unknown outcome holds the conversation; an engine refusal sends nothing;
 * a restart resumes from the engine's own records and never sends twice; no durable journal means no send.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { buildDemo, DEMO, DEMO_NOW, DEMO_SESSION } from "../../../../vnext/src/api/demo.ts";
import { handleStoredAsync } from "../../../../vnext/src/api/storedSystem.ts";
import type { SituationProjection } from "../../../../vnext/src/clientProjection.ts";
import type { Sys } from "../../../../vnext/src/system.ts";
import type { ExecutionRecord } from "../actions/repository";
import type { AuthenticatedUser } from "../identity";
import { engineSendPort, type EngineFns, type JournalSend, type SendJournal } from "./engineSendPort";

const USER: AuthenticatedUser = { ...DEMO_SESSION, sessionId: "s" };
const NOW = Date.parse(DEMO_NOW);
type Call = { fn: string; id?: string; input?: unknown; opts?: unknown; method?: string };
type Exec = "ok" | "reconcile" | "refused" | "failed" | "throw";

/** A recording engine. `draft` and `send` script what execute returns for each kind of proposal. */
function fakeEngine(script: { draft?: Exec; send?: Exec; executions?: Record<string, Partial<ExecutionRecord>[]> } = {}) {
  const calls: Call[] = [];
  const kinds = new Map<string, string>();
  let n = 0;
  const execution = (ref: Record<string, unknown>) => ({ id: `exe-${n}`, state: "SUCCEEDED", googleResourceRef: ref }) as unknown as ExecutionRecord;
  const engine: EngineFns = {
    propose: (async (_u, accountId, input) => {
      const id = `prop-${++n}`; kinds.set(id, (input.action as { type: string }).type);
      calls.push({ fn: "propose", id, input: { accountId, ...input } });
      return { ok: true, proposal: { id }, outcome: "CONFIRMATION_REQUIRED", confirmationRequired: true };
    }) as EngineFns["propose"],
    confirm: (async (_u, id, method) => { calls.push({ fn: "confirm", id, method }); return { ok: true, confirmationId: "conf-1" }; }) as EngineFns["confirm"],
    execute: (async (_u, id, opts) => {
      calls.push({ fn: "execute", id, opts });
      const kind = kinds.get(id) === "CREATE_DRAFT" ? script.draft ?? "ok" : script.send ?? "ok";
      if (kind === "throw") throw new Error("database went away");
      if (kind === "reconcile") return { ok: false, status: "needs_reconcile", reason: "unknown" };
      if (kind === "refused") return { ok: false, status: "refused", outcome: "STALE_RESOURCE", reason: "Draft changed since you reviewed it" };
      if (kind === "failed") return { ok: false, status: "failed", reason: "Recipients not in this conversation" };
      return { ok: true, status: "executed", execution: execution(kinds.get(id) === "CREATE_DRAFT" ? { draftId: "draft-1", messageId: "rev-1", threadId: "t-res" } : { messageId: "sent-1", threadId: "t-res" }), executedIds: ["x"], skipped: [] };
    }) as EngineFns["execute"],
    listExecutionsForProposal: (async (_u, id) => { calls.push({ fn: "list", id }); return (script.executions?.[id] ?? []) as ExecutionRecord[]; }) as EngineFns["listExecutionsForProposal"],
  };
  return { engine, calls: () => calls.filter((c) => c.fn !== "list"), all: calls };
}
/** The send journal with the store's rules: writes only while the claim is held; ids write-once; status forward-only. */
function memJournal(seed: Partial<JournalSend> = {}, claimable = true, loseClaimAfterWrites = Infinity) {
  const rows = new Map<string, JournalSend & { sentMessageId?: string; reason?: string }>();
  let writes = 0;
  const rank = (x: string) => ({ authorized: 0, draft_created: 1, sending: 2 } as Record<string, number>)[x] ?? 3;
  const journal: SendJournal = {
    begin: async () => { const r = rows.get("j-1") ?? { id: "j-1", status: "authorized" as const, draftProposalId: null, sendProposalId: null, ...seed }; rows.set("j-1", r); return { ...r }; },
    claim: async () => claimable && writes < loseClaimAfterWrites,
    update: async (id, change) => {
      if (writes++ >= loseClaimAfterWrites) return false;
      const r = rows.get(id)!;
      const final = r.status === "executed" || r.status === "failed";
      const toStatus = change.status && !final && (r.status === "unknown" ? change.status === "executed" || (change.status === "failed" && change.reason === "RECONCILED_NOT_SENT") : rank(change.status) > rank(r.status)) ? change.status : r.status;
      rows.set(id, { ...r, ...change, status: toStatus, draftProposalId: r.draftProposalId ?? change.draftProposalId ?? null, sendProposalId: r.sendProposalId ?? change.sendProposalId ?? null });
      return true;
    },
  };
  return { journal, row: () => rows.get("j-1") };
}

const list = (sys: Sys) => (handleStoredAsync(sys, DEMO_SESSION, "GET", "/api/vnext/situations", null, engineSendPort(USER, null), NOW) as Promise<{ body: unknown }>).then((r) => (r.body as { situations: SituationProjection[] }).situations);
const residency = async (sys: Sys) => (await list(sys)).find((s) => s.title.startsWith("Data residency"))!;
const approveBody = (c: SituationProjection, over: Record<string, unknown> = {}) => ({ action: "approve", version: c.version, proposalId: c.preparedAction!.proposalId, proposalVersion: c.preparedAction!.proposalVersion, contextVersion: c.preparedAction!.contextVersion, contentHash: c.preparedAction!.contentHash, ...over });
const post = (sys: Sys, id: string, body: unknown, port = engineSendPort(USER, memJournal().journal, fakeEngine().engine), session = DEMO_SESSION) =>
  handleStoredAsync(sys, session, "POST", `/api/vnext/situations/${id}/decision`, body, port, NOW);
const reasons = (r: { body: unknown }) => (r.body as { reasons?: string[] }).reasons;

describe("vNext action authority: a client cannot invent or reshape an action", () => {
  it("the demo's prepared reply is offered for review (precondition)", async () => {
    const c = await residency(buildDemo());
    assert.ok(c.preparedAction && [c.primaryAction, ...c.secondaryActions].some((a) => a?.action === "review"));
  });

  it("unknown actions, extra fields, a card that offers no reply, and any mismatch never reach the engine", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const port = engineSendPort(USER, memJournal().journal, engine);
    const c = await residency(sys);
    const notOffering = (await list(sys)).find((s) => s.title.startsWith("Payment failed"))!;
    const cases: [unknown, number, string, string?][] = [
      [{ action: "send", version: c.version }, 400, "UNKNOWN_ACTION"],
      [{ action: "archive", version: c.version }, 400, "UNKNOWN_ACTION"],
      [{ action: "approve_all", version: c.version }, 400, "UNKNOWN_ACTION"],
      ...["to", "cc", "body", "threadId", "draftId", "accountId", "origin", "idempotencyKey", "confirm", "recipients"].map((f): [unknown, number, string] => [approveBody(c, { [f]: f === "to" ? ["attacker@evil.example"] : "x" }), 400, `UNKNOWN_FIELD:${f}`]),
      [approveBody(c, { version: c.version - 1 }), 409, "STALE_VERSION"],
      [approveBody(c, { proposalId: "prop-999" }), 404, "PROPOSAL"],
      [approveBody(c, { contextVersion: c.preparedAction!.contextVersion + 1 }), 409, "STALE_CONTEXT"],
      [approveBody(c, { contentHash: "0".repeat(64) }), 409, "CONTENT_MISMATCH"],
      [{ ...approveBody(c), version: notOffering.version }, 409, "NOT_OFFERED", notOffering.situationId],
    ];
    for (const [body, status, reason, id] of cases) {
      const r = await post(sys, id ?? c.situationId, body, port);
      assert.equal(r.status, status, `${JSON.stringify(body).slice(0, 80)} -> ${JSON.stringify(r.body).slice(0, 120)}`);
      assert.ok(reasons(r)?.includes(reason), `expected ${reason}, got ${reasons(r)}`);
    }
    assert.deepEqual(calls(), [], "the engine was never called");
    assert.equal((await residency(sys)).version, c.version, "nothing changed");
  });

  it("another user's session cannot approve this user's reply", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort({ ...USER, userId: "u-other" }, memJournal().journal, engine), { tenantId: DEMO_SESSION.tenantId, userId: "u-other" });
    assert.equal(r.status, 404);
    assert.deepEqual(calls(), []);
  });

  it("with no durable write-ahead journal, nothing is sent and nothing changes", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, null, engine));
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["SEND_NOT_DURABLE"]);
    assert.deepEqual(calls(), []);
    assert.equal((await residency(sys)).version, c.version);
  });
});

describe("vNext sends through the existing engine", () => {
  it("a valid approval is CREATE_DRAFT -> SEND_EMAIL bound to the draft revision -> explicit confirmation -> execute, as the user", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const j = memJournal();
    const c = await residency(sys);
    const draftText = sys.drafts.get(sys.proposals.latest(c.situationId)!)!;
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, engine));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const decision = sys.decisions.at(-1)!.id;
    assert.deepEqual(calls(), [
      { fn: "propose", id: "prop-1", input: { accountId: DEMO.gmail, action: { type: "CREATE_DRAFT", params: { threadId: "t-res", inReplyToMessageId: "demo-residency", to: [DEMO.marta], cc: [], subject: "", body: draftText } }, origin: "user" } },
      { fn: "execute", id: "prop-1", opts: { idempotencyKey: `vnext:${decision}:draft`, clientBody: draftText } },
      { fn: "propose", id: "prop-2", input: { accountId: DEMO.gmail, action: { type: "SEND_EMAIL", params: { draftId: "draft-1", threadId: "t-res", messageId: "rev-1" } }, origin: "user" } },
      { fn: "confirm", id: "prop-2", method: "explicit_ui" },
      { fn: "execute", id: "prop-2", opts: { idempotencyKey: `vnext:${decision}:send` } },
    ]);
    assert.deepEqual([j.row()!.status, j.row()!.draftProposalId, j.row()!.sendProposalId, j.row()!.sentMessageId], ["executed", "prop-1", "prop-2", "sent-1"]);
    const after = await residency(sys);
    // Until its echo arrives with the next pull the question still reads open (never quiet), but the send covers it:
    // nothing new is prepared, so no second send can be offered.
    assert.equal(after.preparedAction, null, "no second send is offered");
    assert.ok(sys.turns.some((t) => t.situationId === c.situationId && t.notes.includes("REPLY_ALREADY_SENT")));
    assert.equal((await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, engine))).status, 409);
    assert.equal(calls().length, 5, "and a repeat reaches nothing");
    assert.doesNotMatch(JSON.stringify(r.body), /prop-|draft-1|rev-1|sent-1|t-res|demo-residency/, "no engine or provider id reaches the client");
  });

  it("what is sent is exactly the version the user approved: an edit is a new version; the old one is refused", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const c = await residency(sys);
    const port = engineSendPort(USER, memJournal().journal, engine);
    const e = await post(sys, c.situationId, { action: "edit", version: c.version, proposalId: c.preparedAction!.proposalId, proposalVersion: c.preparedAction!.proposalVersion, contextVersion: c.preparedAction!.contextVersion, body: "Hi Marta, it stays in Frankfurt. Sam" }, port);
    assert.equal(e.status, 200, JSON.stringify(e.body));
    const edited = await residency(sys);
    const old = await post(sys, c.situationId, approveBody(c, { version: edited.version }), port);
    assert.equal(old.status, 409); assert.ok(reasons(old)?.some((x) => /STALE|MISMATCH/.test(x)));
    assert.deepEqual(calls(), []);
    assert.equal((await post(sys, c.situationId, approveBody(edited), port)).status, 200);
    assert.equal(((calls()[0]!.input as { action: { params: { body: string } } }).action.params.body), "Hi Marta, it stays in Frankfurt. Sam");
  });

  it("an unknown outcome (UNKNOWN_NEEDS_RECONCILE) holds the conversation until the user checks; nothing retries it", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine({ send: "reconcile" });
    const j = memJournal();
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, engine));
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["EXECUTION_OUTCOME_UNKNOWN"]);
    const held = await residency(sys);
    assert.deepEqual([held.section, held.reasonCode], ["Decide", "SEND_OUTCOME"]);
    assert.equal(j.row()!.status, "unknown");
    assert.equal(held.preparedAction, null, "nothing to approve while the outcome is unknown");
    assert.deepEqual(reasons(await post(sys, c.situationId, approveBody(c, { version: held.version }), engineSendPort(USER, j.journal, engine))), ["NOT_OFFERED"]);
    assert.equal(calls().filter((x) => x.fn === "execute").length, 2, "draft + one send attempt, never another");
  });

  it("an engine that throws mid-send is an unknown outcome too, never a failure the user could retry", async () => {
    const sys = buildDemo();
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal().journal, fakeEngine({ send: "throw" }).engine));
    assert.deepEqual(reasons(r), ["EXECUTION_OUTCOME_UNKNOWN"]);
    assert.equal((await residency(sys)).reasonCode, "SEND_OUTCOME");
  });

  it("the engine refusing the draft (a recipient outside the conversation) sends nothing; the reply is offered again", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine({ draft: "failed" });
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal().journal, engine));
    assert.equal(r.status, 409);
    assert.ok(!calls().some((x) => (x.input as { action?: { type?: string } })?.action?.type === "SEND_EMAIL"), "no send was proposed");
    assert.ok((await residency(sys)).preparedAction, "the reply is offered again");
  });

  it("a send another process is driving is never driven twice: this one holds the conversation and calls nothing", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine();
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal({}, false).journal, engine));
    // From this process the outcome is unknown: the conversation is held ("check what happened") until a rebuild reads
    // the record the other process completes.
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["EXECUTION_OUTCOME_UNKNOWN"]);
    assert.deepEqual(calls(), []);
    assert.equal((await residency(sys)).reasonCode, "SEND_OUTCOME");
  });

  it("a refused confirmation is resolved by the engine's records: already executed is a send, never a 'failed' the user could retry", async () => {
    const sys = buildDemo();
    const f = fakeEngine();
    const j = memJournal();
    const engine: EngineFns = { ...f.engine,
      confirm: (async () => ({ ok: false, reason: "Proposal already executed" })) as EngineFns["confirm"],
      listExecutionsForProposal: (async (_u: AuthenticatedUser, id: string) => (id === "prop-2" ? [{ state: "SUCCEEDED", googleResourceRef: { messageId: "sent-earlier" } }] : [])) as unknown as EngineFns["listExecutionsForProposal"] };
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, engine));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([j.row()!.status, j.row()!.sentMessageId], ["executed", "sent-earlier"]);
    assert.ok(!f.all.some((x) => x.fn === "execute" && x.id === "prop-2"), "the send itself was not executed again");
  });

  it("a claim lost mid-flight stops this attempt before the send: the conversation is held, the send never executes here", async () => {
    const sys = buildDemo();
    const { engine, all } = fakeEngine();
    const c = await residency(sys);
    // The draft is made (two journal writes), then another process takes over the claim.
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal({}, true, 2).journal, engine));
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["EXECUTION_OUTCOME_UNKNOWN"]);
    assert.ok(!all.some((x) => x.fn === "execute" && x.id === "prop-2") && !all.some((x) => x.fn === "confirm"), "no send was confirmed or executed by this process");
  });

  it("an unknown send whose engine records show it never ran is reconciled as not sent; the reply is offered again", async () => {
    const sys = buildDemo();
    const { engine, calls } = fakeEngine({ executions: { "prop-send-old": [] } });
    const j = memJournal({ status: "unknown", draftProposalId: "prop-draft-old", sendProposalId: "prop-send-old" });
    const c = await residency(sys);
    const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, engine));
    assert.equal(r.status, 409); assert.deepEqual(reasons(r), ["RECONCILED_NOT_SENT"]);
    assert.deepEqual(calls(), [], "nothing is sent while reconciling");
    assert.equal(j.row()!.status, "failed", "the stuck record is closed, so a new approval starts a new one");
    assert.ok((await residency(sys)).preparedAction, "the reply is offered again");
  });

  it("a draft that fails closes its send record (it never holds retention or the slot)", async () => {
    const sys = buildDemo();
    const j = memJournal();
    const c = await residency(sys);
    await post(sys, c.situationId, approveBody(c), engineSendPort(USER, j.journal, fakeEngine({ draft: "failed" }).engine));
    assert.equal(j.row()!.status, "failed");
  });

  it("a restart mid-send resumes from the engine's own records: sent stays sent, in doubt stays held, never a second send", async () => {
    for (const [state, expect] of [["SUCCEEDED", 200], ["EXTERNAL_STARTED", 409], ["UNKNOWN_NEEDS_RECONCILE", 409]] as const) {
      const sys = buildDemo();
      const { engine, calls } = fakeEngine({ executions: { "prop-send-old": [{ state, googleResourceRef: { messageId: "sent-old" } }] } });
      const c = await residency(sys);
      const r = await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal({ status: "sending", draftProposalId: "prop-draft-old", sendProposalId: "prop-send-old" }).journal, engine));
      assert.equal(r.status, expect, state);
      assert.deepEqual(calls(), [], `${state}: no propose, confirm or execute`);
    }
    // The draft was made but the send never started: the draft is reused; only the send runs.
    const sys = buildDemo();
    const { engine, calls } = fakeEngine({ executions: { "prop-draft-old": [{ state: "SUCCEEDED", googleResourceRef: { draftId: "draft-old", messageId: "rev-old" } }] } });
    const c = await residency(sys);
    assert.equal((await post(sys, c.situationId, approveBody(c), engineSendPort(USER, memJournal({ status: "draft_created", draftProposalId: "prop-draft-old" }).journal, engine))).status, 200);
    assert.deepEqual(calls().map((x) => `${x.fn}:${(x.input as { action?: { type?: string } })?.action?.type ?? x.id}`), ["propose:SEND_EMAIL", "confirm:prop-1", "execute:prop-1"]);
    assert.deepEqual((calls()[0]!.input as { action: { params: unknown } }).action.params, { draftId: "draft-old", threadId: "t-res", messageId: "rev-old" });
  });
});
