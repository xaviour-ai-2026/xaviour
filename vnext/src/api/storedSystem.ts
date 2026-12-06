/**
 * The authenticated web binding's view of one user (apps/web routes /vnext and /api/vnext, local only in this phase):
 * that user's vNext system rebuilt from what the shadow stored (events, readings, body evidence, the source cursor),
 * and the API handler run over it. Same replay as the shadow runner's restart (src/shadow/store.ts `replay`): no Gmail
 * call, no model call, no body. It differs from the loopback server (src/api/server.ts) in three ways:
 *   - the source lease is the one the last real pull recorded, restored as it was and never renewed here. A stale source
 *     shows as not current, the canvas cannot say CLEAR because of it, and Live Now fails closed;
 *   - there is no in-memory Executor: every call to it throws. Approving a prepared reply goes through a SendPort over
 *     the application's action engine (src/api/sendPort.ts), and only when the port keeps a durable write-ahead record;
 *     the synchronous path below refuses it. The replay's model cannot draft, so no reply is ever prepared here;
 *   - the session comes from the application's authentication. The caller passes it in; nothing here reads a request.
 * And one difference from the shadow runner's own restart: an uncertain machine subject whose stored reading is empty is
 * left unjudged (not understood), because an empty reading does not prove the model called it low value.
 * Decisions and corrections change this in-memory system only (the caller holds one per user) and are never written back.
 */
import type { EvidenceItem } from "../evidence.ts";
import { FakeExecutor } from "../fakeExecutor.ts";
import { wake } from "../orchestrator.ts";
import { seedSelf } from "../shadow/intake.ts";
import { ReadingCacheModel, ReplayProvider } from "../shadow/plumbing.ts";
import { replay, type CursorRow, type StoredEvent, type StoredItems } from "../shadow/store.ts";
import { createSystem, type Sys } from "../system.ts";
import type { Session } from "../types.ts";
import { refreshLive } from "../liveNow.ts";
import { handle, type ApiResponse } from "./handler.ts";
import { approveThroughPort, type SendPort } from "./sendPort.ts";
import { isSentAnswer, memoryRecoveryPort, recoverThroughPort, type RecoveryPort } from "./recoveryPort.ts";

/** What the shadow stored for one account: everything the replay needs, and nothing else. */
export interface StoredData { events: StoredEvent[]; items: StoredItems[]; evidence: EvidenceItem[]; cursor: CursorRow }

const NO_EXECUTOR = "vNext web binding: no Executor is connected";
/** Nothing in the web binding may reach a mailbox: every Executor call throws. */
export class NoExecutor extends FakeExecutor {
  override propose(): never { throw new Error(NO_EXECUTOR); }
  override confirm(): never { throw new Error(NO_EXECUTOR); }
  override execute(): never { throw new Error(NO_EXECUTOR); }
}

/**
 * Swap in the NoExecutor while keeping who owns each account: Guardian's binding check reads executor.accounts, and an
 * empty map made every prepared reply ACCOUNT_MISMATCH (never overridable), so no reply could be approved.
 */
export function withoutExecution(sys: Sys): void {
  const owners = sys.executor.accounts;
  sys.executor = new NoExecutor(sys.provider, sys.ids, sys.clock);
  owners.forEach((session, accountId) => sys.executor.accounts.set(accountId, session));
}

/**
 * One user's system from their stored data, at `now`. The account must be the session user's own (the caller's check).
 * `versionFloor`: every Situation version starts above it. The caller passes a value above any version an earlier build
 * (or an earlier process) handed out, so a card shown before a rebuild can never match a rebuilt one by accident.
 */
export function buildStoredSystem(opts: { session: Session; accountId: string; accountEmail: string; now: string; data: StoredData; versionFloor?: number; reconcile?: boolean }): Sys {
  const { session, accountId, accountEmail, data } = opts;
  const sys = createSystem({ now: opts.now, session, selfIdentity: accountEmail, accounts: [{ accountId, source: "gmail" }], reconcile: opts.reconcile });
  seedSelf(sys, accountEmail);
  sys.model = new ReadingCacheModel();
  sys.provider = new ReplayProvider(session.tenantId, session.userId, accountEmail);
  withoutExecution(sys);
  restoreLease(sys, accountId, data.cursor);
  // Fail closed on machine subjects with no provable verdict: not understood, never quiet (see `replay`).
  replay(sys, session.userId, data.events, data.items, data.evidence, { quietVerdicts: false });
  if (opts.versionFloor) sys.store.offsetVersions(opts.versionFloor);
  return sys;
}

/** The lease the last real pull recorded. A source never read is "never checked"; a reconnect requirement is kept. */
export function restoreLease(sys: Sys, accountId: string, c: CursorRow): void {
  if (!c.verifiedAt || !c.verifiedUntil) { sys.leases.fail(accountId, "gmail", c.lastError ?? "never_checked", c.reauthRequired); return; }
  sys.leases.restore({ accountId, source: "gmail", verifiedAt: c.verifiedAt, verifiedUntil: c.verifiedUntil, ...(c.lastError ? { lastError: c.lastError } : {}), ...(c.reauthRequired ? { reauthRequired: true } : {}) });
}

/** Approving a prepared reply: the one decision that ends in a send. (Editing only makes a new proposal version.) */
const isSend = (body: unknown): boolean =>
  typeof body === "object" && body !== null && !Array.isArray(body) && (body as { action?: unknown }).action === "approve";

/**
 * One API request over a user's stored system. Real time passes first (a deferral that came due is brought back); the
 * lease is NOT renewed, because nothing was read. A send is refused here, before the Decision API.
 */
/** Real time passes: a deferral that came due is brought back, Live Now is re-checked. Nothing is read, no lease renewed. */
export function advanceTo(sys: Sys, nowMs: number): void {
  const ahead = nowMs - sys.clock.nowMs();
  if (ahead > 0) sys.clock.advance(ahead);
  wake(sys);
  refreshLive(sys);
}

export function handleStored(sys: Sys, session: Session, method: string, url: string, body: unknown, nowMs = Date.now()): ApiResponse {
  advanceTo(sys, nowMs);
  if (method === "POST" && isSend(body)) return { status: 409, body: { error: "refused", reasons: ["SEND_NOT_CONNECTED"] } };
  return handle(sys, session, method, url, body);
}

/** The same, with sends through `port` (the action engine). Anything that is not an approval is handled as above. */
export async function handleStoredAsync(sys: Sys, session: Session, method: string, url: string, body: unknown, port: SendPort, nowMs = Date.now(), recovery: RecoveryPort = memoryRecoveryPort): Promise<ApiResponse> {
  const m = /^\/api\/vnext\/situations\/([a-z]+-\d{1,9})\/decision$/.exec(new URL(url, "http://local").pathname);
  if (method === "POST" && m && isSentAnswer(body)) { advanceTo(sys, nowMs); return recoverThroughPort(sys, session, m[1]!, body, recovery); }
  if (method !== "POST" || !m || !isSend(body)) return handleStored(sys, session, method, url, body, nowMs);
  advanceTo(sys, nowMs);
  return approveThroughPort(sys, session, m[1]!, body, port);
}
