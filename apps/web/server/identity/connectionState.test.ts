/**
 * Post-sign-in routing (Google verification flow): a signed-in user without a
 * LIVE grant goes straight to data OAuth; a live grant goes to the app; a
 * grant revoked at Google is detected through the broker, not the database.
 * Run: pnpm test:connection
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { randomBytes } from "node:crypto";
import { injectKekForTests, getTokenCipher } from "../crypto";
import { ReconnectRequiredError, TokenVault, APPROVED_SCOPES } from "../vault";
import { MemoryGoogleAccountStore, type GoogleAccountRecord } from "../vault/store";
import { DATA_OAUTH_START, resolveLiveConnection, signinDestination } from "./connectionState";
import type { AuthenticatedUser } from "./index";

const user: AuthenticatedUser = { tenantId: "t-conn", userId: "u-conn", sessionId: "s" };
const other: AuthenticatedUser = { tenantId: "t-other", userId: "u-other", sessionId: "s" };
let vault: TokenVault;
let store: MemoryGoogleAccountStore;
const okFetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;

before(async () => {
  injectKekForTests(randomBytes(32));
  store = new MemoryGoogleAccountStore();
  vault = new TokenVault(store, await getTokenCipher(), okFetch);
});
const deps = (broker: (a: GoogleAccountRecord) => Promise<string>) => ({ listAccounts: (u: AuthenticatedUser) => vault.listAccounts(u), accessTokenFor: broker });
const brokerOk = async () => "at";
const brokerRevoked = async (a: GoogleAccountRecord) => { throw new ReconnectRequiredError(a.id); };
const brokerDown = async () => { throw new Error("fetch failed"); };

test("A — invited, never connected → automatic data OAuth redirect", async () => {
  const state = await resolveLiveConnection(user, deps(brokerOk));
  assert.equal(state, "never");
  assert.equal(signinDestination(state), DATA_OAUTH_START);
});

test("C — invited with a live grant → the app directly, no redundant consent", async () => {
  await vault.connect(user, { googleSub: "sub-conn", email: "conn@example.com", refreshToken: "rt-1", grantedScopes: Object.values(APPROVED_SCOPES) });
  const state = await resolveLiveConnection(user, deps(brokerOk));
  assert.equal(state, "connected");
  assert.equal(signinDestination(state), "/");
});

test("E — revoked at Google while signed in → reconnect_required (recovery UI), decided by the broker not the database", async () => {
  // The database still says connected; only Google knows the grant is dead.
  const state = await resolveLiveConnection(user, deps(brokerRevoked));
  assert.equal(state, "reconnect_required");
});

test("a Google outage is NOT a revocation: the connection stays live", async () => {
  assert.equal(await resolveLiveConnection(user, deps(brokerDown)), "connected");
});

test("F / B — sign out and disconnect, then a NEW login → automatic data OAuth redirect", async () => {
  const [acc] = await vault.listAccounts(user);
  const r = await vault.disconnect(user, acc!.id);
  assert.equal(r.ok, true);
  const state = await resolveLiveConnection(user, deps(brokerOk));
  assert.equal(state, "reconnect_required");
  assert.equal(signinDestination(state), DATA_OAUTH_START, "must not stop on a Xaviour Reconnect page");
});

test("D — a user with no session is never routed here: the resolver is per authenticated user, another user sees nothing", async () => {
  assert.equal(await resolveLiveConnection(other, deps(brokerOk)), "never");
});

test("no loop: the data callback returns to '/', which renders the app once the grant is live", async () => {
  await vault.connect(user, { googleSub: "sub-conn", email: "conn@example.com", refreshToken: "rt-2", grantedScopes: Object.values(APPROVED_SCOPES) });
  assert.equal(signinDestination(await resolveLiveConnection(user, deps(brokerOk))), "/");
});
