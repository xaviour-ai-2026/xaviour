/**
 * Snapshot copy language (language Phase 1): the cached snapshot remembers the language it was
 * written in. A request in another language rebuilds it — at most once per 10 minutes on the
 * automatic path (two devices in different languages must never cause a Gmail sync storm) — and an
 * explicit change (force) made while a sync is already running is queued behind it, not lost.
 * No Postgres, no Gmail: the sync runner is a fake. Run: pnpm test:snapshotlang
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AuthenticatedUser } from "../identity";
import type { GoogleAccountContext } from "../google/accountContext";
import { _resetStateForTests, _setClockForTests, _setSyncRunnerForTests, _setSignalLifeFactoryForTests, getSnapshotNonBlocking, type Snapshot } from "./store";
import { coldSnapshot } from "./snapshotLifecycle";
import type { SignalLifeStore, SignalLives } from "./signalLifecycle";
import { runWithLocale } from "../i18n/context";

const memoryLife = (): SignalLifeStore => { const r: SignalLives = {}; return { read: async () => structuredClone(r), update: async (fn) => { fn(r); } }; };
process.env.XAVIOUR_STATE = "json";
const user: AuthenticatedUser = { tenantId: "t-snaplang", userId: "u-snaplang", sessionId: "s" };
const ctx = { account: { id: "acct-lang" } } as unknown as GoogleAccountContext;
const ES = { language: "es" as const, locale: "es-ES" as const };
const EN = { language: "en" as const, locale: "en" as const };
const built = (): Snapshot => ({ ...coldSnapshot({ inFlight: false, lastError: null, lastSuccessAt: 0 }), summary: { dayLabel: "d", messagesUnderstood: 1, handledQuietly: 0, agentStatus: "ok", health: "up_to_date", healthLabel: "ok", statusDetail: [] } });
const tick = () => new Promise((r) => setImmediate(r));
let t = 1_000_000;

describe("snapshot language rebuilds", () => {
  beforeEach(() => { _resetStateForTests(user); t = 1_000_000; _setClockForTests(() => t); _setSignalLifeFactoryForTests(memoryLife); });
  afterEach(() => { _setSyncRunnerForTests(null); _setClockForTests(null); _setSignalLifeFactoryForTests(null); _resetStateForTests(user); });

  it("a request in another language rebuilds once; alternating devices cannot trigger more than one sync per 10 minutes", async () => {
    let calls = 0;
    _setSyncRunnerForTests(async () => { calls++; return built(); });
    await runWithLocale(EN, () => getSnapshotNonBlocking(user, ctx)); await tick(); await tick();
    assert.equal(calls, 1, "first (cold) sync, English");
    await runWithLocale(ES, () => getSnapshotNonBlocking(user, ctx)); await tick(); await tick();
    assert.equal(calls, 2, "Spanish request rebuilt the English snapshot");
    for (let i = 0; i < 6; i++) { t += 5_000; await runWithLocale(i % 2 ? ES : EN, () => getSnapshotNonBlocking(user, ctx)); await tick(); await tick(); }
    assert.equal(calls, 2, "ping-pong between languages within 10 minutes: no further syncs");
    t += 10 * 60_000 + 1;
    await runWithLocale(EN, () => getSnapshotNonBlocking(user, ctx)); await tick(); await tick();
    assert.equal(calls, 3, "after the window, one more rebuild is allowed");
  });

  it("an explicit change (force) while an older-language sync runs is queued behind it, not dropped", async () => {
    const resolvers: ((s: Snapshot) => void)[] = [];
    _setSyncRunnerForTests(() => new Promise<Snapshot>((res) => resolvers.push(res)));
    await runWithLocale(EN, () => getSnapshotNonBlocking(user, ctx));
    resolvers.shift()!(built()); await tick(); await tick(); // English snapshot exists
    t += 6 * 60_000; // stale → an English refresh starts
    await runWithLocale(EN, () => getSnapshotNonBlocking(user, ctx));
    assert.equal(resolvers.length, 1, "English refresh in flight");
    await runWithLocale(ES, () => getSnapshotNonBlocking(user, ctx, true)); // the user just chose Español
    assert.equal(resolvers.length, 1, "not coalesced into a second parallel sync");
    resolvers.shift()!(built()); await tick(); await tick(); await tick();
    assert.equal(resolvers.length, 1, "the Spanish rebuild starts as soon as the English sync finishes");
  });
});
