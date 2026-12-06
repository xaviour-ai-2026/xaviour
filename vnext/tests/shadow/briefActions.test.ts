/**
 * Brief page round 3 (16 Nov 2026): human sender names, the routine-notice rule, the reply saved as a Gmail draft, and
 * "archive what an unsubscribed sender left". Gmail and the action engine are scripted; nothing leaves the machine.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { archiveSender, cleanName, domainName, fromDomain, replyDraft, senderNames, type ArchiveDeps } from "../../../apps/web/server/vnext/briefActions.ts";
import { routineNotice } from "../../src/brief/briefCard.ts";
import { runTurn } from "../../src/orchestrator.ts";
import { arrive, build, OBJECTS, SCENARIO } from "../fixture.ts";

const USER = { tenantId: "t-syn", userId: "u-sam" } as never;
const setup = () => { const sys = build(); arrive(sys, SCENARIO.map((k) => OBJECTS[k]!).filter(Boolean)); return sys; };

test("names: a cleaned domain when the From header says nothing useful", () => {
  assert.equal(domainName("no-reply@service.ryanairemail.com"), "Ryanair");
  assert.equal(domainName("noreply@anthropic.com"), "Anthropic");
  assert.equal(domainName("x@justice.example"), "Justice");
  assert.equal(domainName("a@mail.bbc.co.uk"), "Bbc");
  assert.equal(cleanName("\"Department of Justice\""), "Department of Justice");
  assert.equal(cleanName("no-reply"), null);
  assert.equal(cleanName("billing@x.com"), null);
});

test("names: read once per sender from the From header, cached in memory, never for the owner's own mail", async () => {
  const sys = setup();
  const ids = sys.store.all(sys.session).map((s) => s.id);
  let reads = 0;
  const deps = { headers: async (_u: unknown, _a: string, objectIds: string[]) => { reads++; return objectIds.map((id) => ({ id, fromName: "Caldera Bank", fromEmail: "x@caldera-bank.example" })); } };
  const first = await senderNames(USER, sys, ids, deps, 1_000);
  assert.ok(Object.values(first).every((n) => n === "Caldera Bank"));
  const again = await senderNames(USER, sys, ids, deps, 2_000);
  assert.deepEqual(again, first);
  assert.equal(reads, 1, "the second page load reads nothing from Gmail");
});

test("routine rule: a notice or offer with nothing due in two weeks and nobody waiting is quietly noted", () => {
  const now = Date.parse("2026-11-16T12:00:00Z");
  const r = (o: Partial<Parameters<typeof routineNotice>[0]>) => routineNotice({ tier: "needs_owner", kind: "circular_or_notice", consequence: "service_or_access_loss", deadline: "2027-03-01", memory: null, ...o }, now);
  assert.equal(r({}), true, "a product retirement months away");
  assert.equal(r({ consequence: "none", deadline: null }), true, "a circular with nothing at stake");
  assert.equal(r({ deadline: null }), false, "a loss of access with no date is never routine");
  assert.equal(r({ stakes: "high" }), false);
  assert.equal(r({ action: "pay" }), false);
  assert.equal(r({ consequence: "financial_or_legal", deadline: null }), false, "a tax or legal notice stays");
  assert.equal(r({ engineDue: "2026-11-19" }), false, "the engine dates it within two weeks");
  assert.equal(r({ deadline: "soon" }), false, "an unreadable date is never 'nothing due'");
  assert.equal(r({ deadline: "2026-11-25" }), false, "due within 14 days stays in front");
  assert.equal(r({ consequence: "a_person_is_waiting" }), false);
  assert.equal(r({ kind: "payment_or_invoice" }), false, "a bill is never routine");
  assert.equal(r({ kind: "security_alert" }), false);
  assert.equal(r({ memory: "held_by_floor" }), false, "the safety floor wins");
  assert.equal(r({ tier: "check" }), false);
});

test("reply draft: the engine's own recipients and thread, the owner's text; refused without a prepared reply", async () => {
  const sys = setup();
  const calls: { params?: Record<string, unknown>; key?: string }[] = [];
  const deps = {
    propose: async (_u: unknown, _a: string, p: { action: { params: Record<string, unknown> } }) => { calls.push({ params: p.action.params }); return { ok: true, proposal: { id: "p1", evidence: [] } }; },
    execute: async (_u: unknown, _id: string, o: { idempotencyKey: string }) => { calls.push({ key: o.idempotencyKey }); return { ok: true, execution: { googleResourceRef: { draftId: "d1", messageId: "m1" } } }; },
  } as never;
  const id = sys.store.all(sys.session)[0]!.id;
  assert.equal((await replyDraft(USER, sys, id, { body: "" }, deps)).status, 400);
  const sit = sys.store.all(sys.session).find((s) => { runTurn(sys, s.id, "test:prepare", { prepare: true }); return sys.proposals.latest(s.id)?.status === "presented"; });
  assert.ok(sit, "the fixture prepares a reply");
  const p = sys.proposals.latest(sit.id)!;
  assert.equal((await replyDraft(USER, sys, sit.id, { body: "Hi", proposalId: "other" }, deps)).status, 409, "a reply other than the one shown");
  const r = await replyDraft(USER, sys, sit.id, { body: "Hi Marta,\n\nFrankfurt.\n\nSam", to: ["evil@x.example"], proposalId: p.id }, deps);
  assert.equal(r.status, 200);
  const again = await replyDraft(USER, sys, sit.id, { body: "Hi Marta,\n\nFrankfurt.\n\nSam", proposalId: p.id }, deps);
  assert.deepEqual([again.status, (again.body as { already?: boolean }).already, calls.length], [200, true, 2], "a second tap saves nothing new");
  assert.deepEqual(calls[0]!.params!.to, p.action.to, "recipients come from the proposal, never the page");
  assert.equal(calls[0]!.params!.threadId, sys.log.get(p.anchorEventId).providerRef.containerId);
  assert.match(calls[1]!.key!, /^vnext:replydraft:/);
  p.status = "withdrawn";
  assert.equal((await replyDraft(USER, sys, sit.id, { body: "x", proposalId: p.id }, deps)).status, 409, "no prepared reply on the card: refused");
  assert.equal((await replyDraft(USER, sys, "sit-999999", { body: "x" }, deps)).status, 404);
});

test("archive after unsubscribe: only that sender's domain moves, in batches of 50; undo puts it back", async () => {
  const moved: { ids: string[]; add: string[]; remove: string[] }[] = [];
  const ids = Array.from({ length: 60 }, (_, i) => `m${i}`);
  const deps: ArchiveDeps = {
    ctx: async () => ({}) as never,
    list: async () => ({ ids, resultSizeEstimate: ids.length }),
    heads: async (_c, xs) => xs.map((id, i) => ({ id, fromEmail: i === 0 ? "a@notjobs.example" : i === 1 ? "b@mail.jobs.example" : "c@jobs.example", hasListUnsubscribe: i !== 2, labelIds: i === 3 ? ["STARRED"] : [] }) as never),
    ensure: async () => "L1", find: async () => "L1",
    modify: async (_c, xs, add, remove) => { moved.push({ ids: xs, add, remove }); },
  };
  const r = await archiveSender(USER, "acc", "jobs.example", false, deps);
  assert.deepEqual(r.body, { moved: 57 }, "notjobs.example is not jobs.example; a non-newsletter and a starred message stay");
  assert.deepEqual(moved.map((m) => m.ids.length), [50, 7]);
  assert.deepEqual([moved[0]!.add, moved[0]!.remove], [["L1"], ["INBOX"]]);
  moved.length = 0;
  await archiveSender(USER, "acc", "jobs.example", true, deps);
  assert.deepEqual([moved[0]!.add, moved[0]!.remove], [["INBOX"], ["L1"]]);
  assert.equal(fromDomain("x@jobs.example.evil.example", "jobs.example"), false);
});
