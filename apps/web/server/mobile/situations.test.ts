/**
 * Contract tests for the vNext mobile projection (xaviour.mobile.situations/1): section mapping,
 * "all clear" only when the backend can vouch for it, no invented fields, Live Now selection over
 * the lifecycle-filtered signals, stable versions, no provider ids on the wire, request language.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DraftState, Signal } from "@xaviour/core/schemas";
import { runWithLocale } from "../i18n/context";
import { projectSituations, findSituation, publicId, rawIdOf, SITUATION_ID, type ProjectionInput } from "./situations";
import type { SituationDTO } from "./situationsContract";
import { NOW, completeJob, connected, decision, flight, handledNone, handledSome, otp, renewal, review, security, snapshot, waiting } from "./situationsFixtures";

const KEY = "t-test:u-test";
const project = (over: Partial<ProjectionInput> = {}) =>
  projectSituations({ snapshot: snapshot(), connection: connected, tidyJob: null, draftFor: () => undefined, now: NOW, idKey: KEY, handled: handledNone, ...over });
const sectionOf = (p: ReturnType<typeof project>, key: string) => p.sections.find((s) => s.key === key)!;

describe("mobile situations projection", () => {
  it("maps pending decisions → Today, open review → Decide, unresolved waiting → Waiting, the plan → Tidy", () => {
    const p = project({
      snapshot: snapshot({
        decisions: [decision("d-1"), decision("d-2", { state: "decided" }), decision("d-3", { state: "deferred" })],
        review: [review("r-1"), review("r-2", { state: "answered" })],
        waiting: [waiting("w-1"), waiting("w-2", { state: "resolved" })],
        tidy: { ...snapshot().tidy, safeToTidy: 184, categories: [{ key: "promotions", label: "Old promotions", count: 184 }] },
      }),
    });
    assert.equal(p.contract, "xaviour.mobile.situations/1");
    assert.deepEqual(p.sections.map((s) => [s.key, s.count]), [["today", 1], ["decide", 1], ["waiting", 1], ["tidy", 1]]);
    assert.equal(sectionOf(p, "today").outcome, "1 needs you now");
    assert.equal(sectionOf(p, "decide").outcome, "1 needs your judgment");
    assert.equal(sectionOf(p, "waiting").outcome, "1 being watched");
    // The classifier's routine count (41) is never presented as handled; with nothing archived yet the
    // outcome says what is ready. With real handled records the outcome is the actual archived count.
    assert.equal(sectionOf(p, "tidy").outcome, "184 ready to quiet");
    const withHandled = project({ handled: handledSome, snapshot: snapshot({ tidy: { ...snapshot().tidy, safeToTidy: 184, categories: [{ key: "promotions", label: "Old promotions", count: 184 }] } }) });
    assert.equal(sectionOf(withHandled, "tidy").outcome, "23 handled");
    const t = sectionOf(withHandled, "tidy").situations[0]!.tidy!;
    assert.deepEqual([t.handled.handledCurrent, t.handled.verifiedHandled, t.handled.knownRoutine], [23, 23, 41]);
    assert.ok(!JSON.stringify(withHandled).includes("41 handled"), "the index count is never labelled handled");
    assert.equal(t.autoHandle.title, "Auto Handle");
  });

  it("Handled exists on its own when Xaviour currently holds archived mail, with human lines and no job id in copy", () => {
    const p = project({ handled: handledSome });
    const s = sectionOf(p, "tidy").situations[0]!;
    assert.equal(s.title, "23 messages handled quietly.");
    assert.equal(s.primaryAction, null, "nothing to start, nothing to undo without a live job");
    assert.deepEqual(s.tidy!.handled.lines.slice(0, 3), ["23 messages handled", "23 confirmed in Gmail", "2 brought back"]);
    assert.equal(s.tidy!.handled.categories[0]?.label, "Promotions & sales");
    assert.ok(!/Tidy job|[0-9a-f]{8}-[0-9a-f]{4}/.test(JSON.stringify(p)), "no job ids or audit notes on the wire");
  });

  it("says all clear only when the sync is current AND the account is connected", () => {
    assert.equal(sectionOf(project(), "today").state, "all_clear");
    for (const phase of ["cold", "syncing", "failed"] as const) {
      const s = sectionOf(project({ snapshot: snapshot({}, phase) }), "today");
      assert.equal(s.state, "unknown", phase);
      assert.notEqual(s.outcome, "All clear");
    }
    const off = project({ connection: { state: "attentionRequired", accountLabel: "me@example.com", reason: "Reconnect" } });
    assert.equal(sectionOf(off, "decide").state, "unknown");
    assert.equal(off.freshness.degraded, true);
    assert.equal(off.liveNow, null);
    assert.equal(off.quiet, null);
  });

  it("header (optional v2 field): clear only when the sync vouches; needs_you when Today or Decide holds anything; checking, degraded, disconnected otherwise", () => {
    const base = project();
    assert.equal(base.header?.status, base.sections.some((s) => (s.key === "today" || s.key === "decide") && s.count > 0) ? "needs_you" : "clear");
    const empty = project({ snapshot: snapshot({ decisions: [], review: [] }) });
    assert.deepEqual(empty.header, { status: "clear", line: empty.quiet?.line ?? null });
    assert.equal(project({ snapshot: snapshot({ decisions: [], review: [] }, "cold") }).header?.status, "checking");
    assert.equal(project({ snapshot: snapshot({ decisions: [], review: [] }, "syncing") }).header?.status, "checking");
    assert.equal(project({ snapshot: snapshot({ decisions: [], review: [] }, "failed") }).header?.status, "degraded");
    assert.equal(project({ connection: { state: "disconnected", accountLabel: null, reason: "none" } }).header?.status, "disconnected");
    const busy = project({ snapshot: snapshot({}, "syncing") });
    if (busy.sections.some((s) => (s.key === "today" || s.key === "decide") && s.count > 0)) assert.equal(busy.header?.status, "needs_you", "work in hand outranks checking");
  });

  it("invents nothing: no deadline, relationship or draft the backend did not produce", () => {
    const t = project({ snapshot: snapshot({ decisions: [decision("d-1")] }) }).sections[0]!.situations[0]!;
    assert.equal(t.dueAt, null);
    assert.equal(t.nextMove?.when, null);
    assert.equal(t.party?.relationshipLabel, null);
    assert.equal(t.prepared, null, "a decision with no reply disposition offers no draft");
    assert.equal(t.primaryAction?.actionId, "choose:resolved");
  });

  it("offers a prepared reply only once it exists; saving it needs the reviewed text and a confirmation", () => {
    const dispo = { replyDisposition: { disposition: "reply_needed" as const, why: [] } };
    const onRequest = project({ snapshot: snapshot({ decisions: [decision("d-1", dispo)] }) }).sections[0]!.situations[0]!;
    assert.deepEqual([onRequest.prepared?.status, onRequest.prepared?.text], ["on_request", null]);
    assert.ok(onRequest.secondaryActions.some((a) => a.actionId === "prepare_reply"));
    assert.ok(!JSON.stringify(onRequest).includes("save_draft"));

    const draft = { decisionId: "d-1", status: "ready", body: "Hi Cedar team, Thursday works.", revisions: 0, canSend: false } as DraftState;
    const ready = project({ snapshot: snapshot({ decisions: [decision("d-1", dispo)] }), draftFor: () => draft }).sections[0]!.situations[0]!;
    assert.equal(ready.prepared?.text, "Hi Cedar team, Thursday works.");
    assert.equal(ready.primaryAction?.actionId, "save_draft");
    assert.equal(ready.primaryAction?.effect, "gmail_draft");
    assert.equal(ready.primaryAction?.input, "draft_text");
    assert.ok(ready.primaryAction?.confirm, "a Gmail write is confirmed first");
    assert.equal(ready.primaryAction?.reversible, false);
  });

  it("Decide: a recommendation offers its choice, an alternative and corrections; a clarification asks with answers only", () => {
    const [rec] = project({ snapshot: snapshot({ review: [review("r-1")] }) }).sections[1]!.situations as SituationDTO[];
    assert.equal(rec!.kind, "recommendation");
    assert.equal(rec!.recommendation, "Claim the €180 they owe you.");
    assert.equal(rec!.primaryAction?.actionId, "answer:claim");
    assert.equal(rec!.alternative?.actionId, "answer:voucher");
    assert.deepEqual(rec!.corrections.map((a) => a.actionId), ["answer:voucher", "answer:skip"]);
    assert.equal(rec!.party?.name, "Nordwind Airlines");

    const [ask] = project({ snapshot: snapshot({ review: [review("r-2", { recommendation: undefined, belief: undefined })] }) }).sections[1]!.situations as SituationDTO[];
    assert.equal(ask!.kind, "clarification");
    assert.equal(ask!.primaryAction, null);
    assert.deepEqual(ask!.answers.map((a) => a.actionId), ["answer:claim", "answer:voucher", "answer:skip"]);
    assert.equal(ask!.canCorrect, false);
  });

  it("Waiting: a soft review point is never shown as a due date; only aging marks it late", () => {
    const soft = waiting("w-1", { aging: "calm", softReview: { at: new Date(NOW + 86400_000).toISOString(), days: 7, due: true } });
    const [w] = project({ snapshot: snapshot({ waiting: [soft] }) }).sections[2]!.situations as SituationDTO[];
    assert.equal(w!.track?.nextCheckAt, null);
    assert.equal(w!.track?.late, false);
    assert.equal(w!.nextMove?.owner, "them");
    assert.equal(w!.primaryAction?.actionId, "save_nudge");
    const [owe] = project({ snapshot: snapshot({ waiting: [waiting("w-2", { direction: "you_owe" })] }) }).sections[2]!.situations as SituationDTO[];
    assert.equal(owe!.nextMove?.owner, "you");
    assert.equal(owe!.primaryAction, null, "no nudge to someone you owe");
  });

  it("Tidy: a finished job offers Bring them back; nothing offered while it runs", () => {
    const done = project({ tidyJob: completeJob("job-1") }).sections[3]!.situations[0]!;
    assert.equal(done.primaryAction?.actionId, "tidy_undo:job-1");
    const running = project({ tidyJob: { ...completeJob("job-2"), status: "running" } }).sections[3]!.situations[0]!;
    assert.equal(running.primaryAction, null);
  });

  it("Live Now: security outranks a flight; renewals and far-off flights are not 'now'; no countdown without a stated time", () => {
    const p = project({ snapshot: snapshot({ signals: [flight("f-1", 2 * 3600_000), security("s-1"), renewal("n-1")] }) });
    assert.equal(p.liveNow?.liveId, publicId(KEY, "l", "s-1"));
    assert.equal(p.liveNow?.needsAction, true);
    assert.equal(p.liveNow?.expiresAt, null);
    assert.equal(p.liveNow?.peekVerb, null, "basis none → the phone must not count down");
    assert.equal(project({ snapshot: snapshot({ signals: [renewal("n-1")] }) }).liveNow, null);
    assert.equal(project({ snapshot: snapshot({ signals: [flight("f-2", 3 * 86400_000)] }) }).liveNow, null);
    const f = project({ snapshot: snapshot({ signals: [flight("f-1", 2 * 3600_000)] }) }).liveNow!;
    assert.deepEqual([f.category, f.peekVerb, f.needsAction, f.verifiedUntil !== null], ["flight", "Departs", false, true]);
    const code = project({ snapshot: snapshot({ signals: [otp("o-1")] }) }).liveNow!;
    assert.equal(code.actions[0]?.actionId, "reveal_code");
  });

  it("versions are stable for the same state and change when the user-visible state changes", () => {
    const a = project({ snapshot: snapshot({ decisions: [decision("d-1")] }) }).sections[0]!.situations[0]!.version;
    const b = project({ snapshot: snapshot({ decisions: [decision("d-1")] }) }).sections[0]!.situations[0]!.version;
    const c = project({ snapshot: snapshot({ decisions: [decision("d-1", { headline: "Changed" })] }) }).sections[0]!.situations[0]!.version;
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it("versions survive text that ages and a renewed Live Now lease, so a tap is not refused as stale for nothing", () => {
    const at = (narrative: string) => project({ snapshot: snapshot({ decisions: [decision("d-1", { narrative, lead: narrative })] }) }).sections[0]!.situations[0]!.version;
    assert.equal(at("Maria wrote 2 h ago."), at("Maria wrote 3 h ago."));
    const live = (leaseMs: number) => project({ snapshot: snapshot({ signals: [{ ...flight("f-1", 3600_000), liveUntil: new Date(NOW + leaseMs).toISOString() }] }) }).liveNow!.version;
    assert.equal(live(5 * 60_000), live(10 * 60_000));
    const tidy = (n: number) => project({ snapshot: snapshot({ tidy: { ...snapshot().tidy, safeToTidy: n, categories: [{ key: "promotions", label: "Old promotions", count: n }] } }) }).sections[3]!.situations[0]!.version;
    assert.notEqual(tidy(184), tidy(185), "the confirmed count is part of what the user agrees to");
  });

  it("a saved nudge is never offered again", () => {
    const w = project({ snapshot: snapshot({ waiting: [waiting("w-1", { state: "nudged" })] }) }).sections[2]!.situations[0]!;
    assert.equal(w.primaryAction, null);
    assert.equal(w.orbitActions.length, 0);
  });

  it("never puts a provider id on the wire — not even inside a Situation id — and ids are per user", () => {
    // Real store ids embed Gmail message/thread ids (d-<msgId>, w-<threadId>, sig-<msgId>).
    const gmail = "18c2f9a3b4e5d6f7";
    // (The fixtures title records after their ids; real titles come from mail, so give these neutral ones.)
    const snap = snapshot({
      decisions: [decision(`d-${gmail}`, { headline: "Cedar Dental closes tomorrow." })], review: [review(`r-${gmail}`, { question: "Claim the €180?" })],
      waiting: [waiting(`w-${gmail}`)], signals: [{ ...flight(`sig-${gmail}`, 3600_000), title: "Flight to Madrid", summary: "Gate B32" } as Signal],
    });
    const p = project({ snapshot: snap });
    const wire = JSON.stringify(p);
    assert.ok(!/PROVMSG|PROVTHR/.test(wire));
    assert.ok(!wire.includes(gmail), "the Gmail id must not appear anywhere, ids included");
    const ids = [...p.sections.flatMap((s) => s.situations.map((x) => x.situationId)), p.liveNow!.liveId];
    for (const id of ids) assert.match(id, SITUATION_ID);
    assert.equal(rawIdOf(snap, KEY, ids[0]!), `d-${gmail}`, "the server maps the opaque id back");
    assert.equal(rawIdOf(snap, "t-other:u-other", ids[0]!), null, "another user's key resolves nothing");
    assert.notEqual(project({ snapshot: snap, idKey: "t-other:u-other" }).sections[0]!.situations[0]!.situationId, ids[0]);
    assert.ok(findSituation(p, ids[0]!) && findSituation(p, p.liveNow!.liveId));
  });

  it("speaks the request language (Spanish shell copy; mail text passes through)", () => {
    const p = runWithLocale({ language: "es", locale: "es-ES" }, () => project({ snapshot: snapshot({ decisions: [decision("d-1")] }) }));
    assert.equal(sectionOf(p, "today").title, "Hoy");
    assert.equal(sectionOf(p, "today").outcome, "1 te necesita ahora");
    assert.equal(p.sections[0]!.situations[0]!.title, "Headline d-1");
  });

  it("carries today's calendar as an optional overview with the next event (v1 clients ignore it)", () => {
    const day = { dayLabel: "Monday 5 October", headline: "Two things today", summary: "Straightforward.", whyNote: "",
      items: [
        { itemId: "c-1", kind: "meeting" as const, timeLabel: "08:00", title: "Stand-up", narrative: "", startsAt: "2026-10-05T07:00:00.000Z", endsAt: "2026-10-05T07:30:00.000Z", allDay: false },
        { itemId: "c-2", kind: "meeting" as const, timeLabel: "12:00", title: "Lunch", narrative: "At the office", startsAt: "2026-10-05T11:00:00.000Z", endsAt: "2026-10-05T12:00:00.000Z", allDay: false },
      ] };
    const p = project({ snapshot: snapshot({ calendar: day }) });
    assert.equal(p.calendar?.items.length, 2);
    assert.deepEqual(p.calendar?.next, { when: "12:00", title: "Lunch" }, "the first event that has not started at NOW (09:00Z)");
    assert.equal(p.calendar?.items[1]?.detail, "At the office");
    const disconnected = project({ connection: { state: "disconnected", accountLabel: null, reason: "x" } });
    assert.equal(disconnected.calendar, null, "no calendar is claimed while disconnected");
  });
});
