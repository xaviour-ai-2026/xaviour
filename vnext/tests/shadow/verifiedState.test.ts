/**
 * Phase 3A-VS: the Verified-state compiler (src/verified-state/compiler.ts) and the offline A/B harness (src/verified-state/ab.ts).
 * Synthetic data only. What must hold: trusted (CONFIRMED) claims alone confirm and supersede; candidates never do;
 * same-time trusted disagreement is a conflict; deadlines are multi-valued; entities join only on a same-organisation
 * reference relation; traversal is bounded; provenance is at most three source events; and under Arm B the SAME
 * Xaviour rules decide, with no path to watching, quiet or CLEAR from body evidence.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { explainAttention } from "../../src/attention.ts";
import { parseAnswer, reason, type SituationContext } from "../../src/verified-state/ab.ts";
import { compiledStateReader, compile, entitiesFor, MAX_ENTITIES } from "../../src/verified-state/compiler.ts";
import { combineEvidence, readBodyDeterministic, readMarkerOf, relateBodies, type ModelEvidence } from "../../src/evidence.ts";
import type { ModelBackend } from "../../src/shadow/modelRouter.ts";
import type { Sys } from "../../src/system.ts";
import { arrive, build, OBJECTS, SELF } from "../fixture.ts";

const T = (h: number, m = 0) => `2026-10-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
const NONE: ModelEvidence = { next_move: null, payment_status: null, action_required: null, initiated_by_user: null, deadline: null, authored_by_reader: null };
let n = 0;
const bot = (sys: Sys, a: string) => { sys.graph.add(a, "org", [a], "automated", "deterministic"); return a; };
const bodies = new Map<string, string>();
function notice(sys: Sys, from: string, subject: string, at: string, body: string, model: Partial<ModelEvidence> | null, thread?: string) {
  const id = `vs${++n}`;
  arrive(sys, [{ ...OBJECTS.m1!, objectId: id, containerId: thread ?? `th-${id}`, author: from, participants: [from, SELF], title: subject, body, occurredAt: at }]);
  const e = sys.log.byObject(id)!;
  bodies.set(id, body);
  sys.evidence.set(e.id, combineEvidence(sys, e, readBodyDeterministic(body, { occurredAt: at }), model === null ? null : { ...NONE, ...model }, { readAt: "t", attempt: 1 }));
  return id;
}
function relate(sys: Sys, ids: string[]) {
  const reads = ids.map((id) => { const e = sys.log.byObject(id)!; return { eventId: e.id, subject: readMarkerOf(sys, e.id)!.subject, refs: readBodyDeterministic(bodies.get(id)!, { occurredAt: e.occurredAt }).refs }; });
  for (const [eventId, rel] of relateBodies(reads)) readMarkerOf(sys, eventId)!.relations = rel;
}
const SUP = "no-reply-support@cloud.example";
const factsOf = (sys: Sys, id: string, p: string) => compile(sys).facts.get(compile(sys).entityOfSubject.get(readMarkerOf(sys, sys.log.byObject(id)!.id)!.subject)!)!.filter((f) => f.predicate === p);

test("VS1 lifecycle: a later trusted value supersedes; a candidate never does; same-time trusted disagreement conflicts; deadlines are many", () => {
  const sys = build(); bot(sys, SUP);
  const S = "[Case 100000000000001] New correspondence added";
  const a = notice(sys, SUP, S, T(6), "Please reply with the region.", { next_move: "user" });
  notice(sys, SUP, S, T(8), "Our service team is currently reviewing your request.", { next_move: "other" });
  const moves = factsOf(sys, a, "next_move");
  assert.deepEqual(moves.map((f) => [f.value, f.status]), [["user", "SUPERSEDED"], ["other", "CONFIRMED"]]);
  // A newer candidate stays in force beside the confirmed value; it supersedes nothing.
  notice(sys, SUP, S, T(9), "Hello.", { next_move: "user" });
  assert.deepEqual(factsOf(sys, a, "next_move").filter((f) => f.status !== "SUPERSEDED").map((f) => [f.value, f.status]), [["other", "CONFIRMED"], ["user", "CANDIDATE"]]);
  // Two trusted values at the same moment: conflicted, both kept.
  const c = build(); bot(c, SUP);
  const x = notice(c, SUP, S, T(8), "Please reply with the region.", { next_move: "user" });
  notice(c, SUP, S, T(8), "Our service team is currently reviewing your request.", { next_move: "other" });
  assert.deepEqual(factsOf(c, x, "next_move").map((f) => f.status), ["CONFLICTED", "CONFLICTED"]);
  assert.equal(compile(c).stats.conflicted, 1);
  // Deadlines are multi-valued: two confirmed dates are both in force, never a conflict.
  const d = build(); bot(d, SUP);
  const y = notice(d, SUP, S, T(6), "Versions will be retired before 2026-11-30.", { deadline: "2026-11-30" });
  notice(d, SUP, S, T(8), "Snapshots will be retired before 2026-12-15.", { deadline: "2026-12-15" });
  assert.deepEqual(factsOf(d, y, "deadline").map((f) => [f.value, f.status]), [["2026-11-30", "CONFIRMED"], ["2026-12-15", "CONFIRMED"]]);
});

test("VS2 entities join only on a same-organisation reference relation; amounts relate, never merge; traversal is bounded; provenance ≤ 3", () => {
  const sys = build(); bot(sys, SUP); bot(sys, "no-reply@other.example");
  const a = notice(sys, SUP, "Cloud Support: You have opened a new Support case: 100000000000001", T(6), "Case 100000000000001 opened.", null);
  const b = notice(sys, SUP, "Ticket update", T(7), "Regarding case 100000000000001: we are reviewing.", null);
  const f = notice(sys, "no-reply@other.example", "Ticket update", T(7), "Regarding case 100000000000001: we are reviewing.", null);
  relate(sys, [a, b, f]);
  const st = compile(sys);
  const ent = (id: string) => st.entityOfSubject.get(readMarkerOf(sys, sys.log.byObject(id)!.id)!.subject);
  assert.equal(ent(a), ent(b), "same organisation, same reference: one entity");
  assert.notEqual(ent(a), ent(f), "another organisation is a veto");
  assert.ok(st.mergeLog.length >= 1 && st.mergeLog.every((m) => m.via === "same_payment_reference"), "every merge names its hard key");
  // A reference both bodies merely mention (beside another one) is not a hard key: related, never merged.
  const mm = build(); bot(mm, SUP);
  const m1 = notice(mm, SUP, "Ticket update", T(6), "About case 100000000000001.", null);
  const m2 = notice(mm, SUP, "Ticket update", T(7), "About case 100000000000001 and case 100000000000002.", null);
  relate(mm, [m1, m2]);
  const sm = compile(mm);
  assert.notEqual(sm.entityOfSubject.get(readMarkerOf(mm, mm.log.byObject(m1)!.id)!.subject), sm.entityOfSubject.get(readMarkerOf(mm, mm.log.byObject(m2)!.id)!.subject));
  assert.equal(sm.stats.relations, 1);
  // Twenty invoices of the same amount from one sender: related for traversal, never merged; traversal stops at the bounds.
  const t = build(); const bill = bot(t, "billing@shop.example");
  const ids = Array.from({ length: 20 }, (_, i) => notice(t, bill, `Order ${100000 + i} receipt`, T(6, i), `Receipt for order ${100000 + i}: EUR 10.00.`, null));
  relate(t, ids);
  const s2 = compile(t);
  assert.equal(new Set(ids.map((id) => s2.entityOfSubject.get(readMarkerOf(t, t.log.byObject(id)!.id)!.subject))).size, 20, "an amount alone merges nothing");
  const reach = entitiesFor(s2, t, t.correlator.situationOf(t.log.byObject(ids[0]!)!.id)!);
  assert.ok(reach.length <= MAX_ENTITIES);
  // Provenance: at most three source events per fact, the fact's own first.
  const p = build(); bot(p, SUP);
  const S = "[Case 100000000000009] New correspondence added";
  for (let i = 0; i < 6; i++) notice(p, SUP, S, T(6 + i), "Our service team is currently reviewing your request.", { next_move: "other" });
  const facts = [...compile(p).facts.values()].flat();
  assert.ok(facts.every((x) => x.sourceIds.length >= 1 && x.sourceIds.length <= 3 && x.sourceIds[0] === x.eventId));
});

test("VS3 under Arm B the same Xaviour rules decide: no body path to watching or quiet; the payment lowering stays exact", () => {
  const sys = build(); bot(sys, SUP);
  notice(sys, SUP, "Cloud Support: You have opened a new Support case: 100000000000001", T(6), "We will get back to you.", { next_move: "other" });
  const last = notice(sys, SUP, "[Case 100000000000001] New correspondence added", T(8), "Our service team is currently reviewing your request.", { next_move: "other" });
  sys.evidenceReader = compiledStateReader(compile(sys));
  assert.equal(explainAttention(sys, sys.store.get(sys.correlator.situationOf(sys.log.byObject(last)!.id)!)).level, "watching"); // Phase 3G: the vendor's own word moves the case to Waiting
  const BILL = "billing-noreply@mail.acme.example";
  const p = build(); bot(p, BILL);
  const d = notice(p, BILL, "Acme Workspace: Payment was declined for example.org", T(8), "Your payment of EUR 49.00 for invoice INV-2026-0042 was declined.", { payment_status: "failed" }, "th-p");
  const r = notice(p, BILL, "Acme Workspace: We've received your payment for example.org", T(9), "We've received your payment of EUR 49.00 for invoice INV-2026-0042. Thank you for your payment.", { payment_status: "received" }, "th-p");
  relate(p, [d, r]);
  p.evidenceReader = compiledStateReader(compile(p));
  assert.deepEqual(explainAttention(p, p.store.get(p.correlator.situationOf(p.log.byObject(d)!.id)!)), { level: "quiet", reason: "NOTICE_SUPERSEDED" }); // Phase 3G: handled
  assert.ok(compiledStateReader(compile(p)).factsFor(p, p.correlator.situationOf(p.log.byObject(d)!.id)!).every((f) => f.status !== "SUPERSEDED"), "pruned to facts in force");
});

test("VS4 the A/B reasoning step: strict answers, recorded once, replayed with no call", async () => {
  assert.deepEqual(parseAnswer('{"next_move_owner":"OTHER","user_action_now":"no","due":null,"summary":"Vendor is reviewing."}'), { next_move_owner: "OTHER", user_action_now: "no", due: null, summary: "Vendor is reviewing." });
  assert.equal(parseAnswer('{"next_move_owner":"the vendor","user_action_now":"no"}'), null);
  const dir = mkdtempSync(path.join(tmpdir(), "vnext-ab-"));
  try {
    let calls = 0;
    const backend: ModelBackend = { modelIdFor: () => "eu.anthropic.claude-haiku-4-5-20251001-v1:0", complete: async () => { calls++; return { text: '{"next_move_owner":"USER","user_action_now":"yes","due":null,"summary":"Pay the invoice."}', inputTokens: 300, outputTokens: 30, latencyMs: 5, modelId: "eu.anthropic.claude-haiku-4-5-20251001-v1:0" }; } };
    const ctx: SituationContext[] = [{ situationId: "sit-1", level: "needs_you", reason: "NOTICE_ACTION", text: '{"messages":[]}', records: 0, staleRecords: 0, conflicted: 0, provenance: { records: 0, resolved: 0 } }];
    const cache = path.join(dir, "cache.json");
    const H = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
    const first = await reason(backend, cache, ctx, 0.1, H);
    const second = await reason(null, cache, ctx, 0.1, H);
    await assert.rejects(reason({ ...backend, modelIdFor: () => "another-model" }, path.join(dir, "other.json"), ctx, 0.1, H), /pinned/);
    assert.equal(calls, 1);
    assert.deepEqual([first.get("sit-1")!.cached, second.get("sit-1")!.cached, second.get("sit-1")!.answer!.user_action_now], [false, true, "yes"]);
    // Another repetition is another sample: a fresh call, recorded under its own key.
    await reason(backend, cache, ctx, 0.1, H, 2);
    assert.equal(calls, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
