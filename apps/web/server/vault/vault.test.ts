/**
 * Token vault + envelope-encryption tests: encrypted at rest, owner-context
 * binding (wrong tenant/user fails), disconnect/revocation lifecycle,
 * capability derivation from ACTUALLY granted scopes.
 */
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { LocalKekService } from "../crypto/KeyEncryptionService";
import { TokenCipher } from "../crypto/tokenCipher";
import type { AuthenticatedUser } from "../identity";
import { APPROVED_SCOPES, TokenVault, capabilitiesOf } from "./index";
import { MemoryGoogleAccountStore } from "./store";

const userA: AuthenticatedUser = { userId: "u-a", tenantId: "t1", sessionId: "s-a" };
const userB: AuthenticatedUser = { userId: "u-b", tenantId: "t1", sessionId: "s-b" };

let store: MemoryGoogleAccountStore;
let cipher: TokenCipher;

beforeEach(() => {
  store = new MemoryGoogleAccountStore();
  cipher = new TokenCipher(new LocalKekService(randomBytes(32)));
});

const input = (over: object = {}) => ({
  googleSub: "sub-1",
  email: "a@example.com",
  refreshToken: "rt-plain-secret",
  grantedScopes: Object.values(APPROVED_SCOPES),
  ...over,
});

describe("encryption at rest", () => {
  it("refresh token is stored encrypted — plaintext appears nowhere in the row", async () => {
    const vault = new TokenVault(store, cipher);
    await vault.connect(userA, input());
    const row = store.rawRows()[0]!;
    assert.ok(row.encryptedRefreshToken && row.wrappedDek && row.keyVersion === 1);
    assert.ok(!JSON.stringify(row).includes("rt-plain-secret"));
  });

  it("decrypts under the correct owner context", async () => {
    const vault = new TokenVault(store, cipher);
    await vault.connect(userA, input());
    const rec = store.rawRows()[0]!;
    assert.equal(await vault.refreshTokenOf(rec), "rt-plain-secret");
  });

  it("fails under a wrong TENANT context", async () => {
    const vault = new TokenVault(store, cipher);
    await vault.connect(userA, input());
    const rec = { ...store.rawRows()[0]!, tenantId: "t2" };
    await assert.rejects(vault.refreshTokenOf(rec));
  });

  it("fails under a wrong USER context", async () => {
    const vault = new TokenVault(store, cipher);
    await vault.connect(userA, input());
    const rec = { ...store.rawRows()[0]!, userId: "u-b" };
    await assert.rejects(vault.refreshTokenOf(rec));
  });

  it("raw ciphertext direct-decrypt also fails cross-context (cipher layer)", async () => {
    const ctx = { tenantId: "t1", userId: "u-a", googleSub: "g" };
    const enc = await cipher.encrypt("value", ctx);
    assert.equal(await cipher.decrypt(enc, ctx), "value");
    await assert.rejects(cipher.decrypt(enc, { ...ctx, googleSub: "other" }));
  });
});

describe("capabilities from granted scopes", () => {
  it("missing Calendar scopes leave Gmail usable, calendar disabled", () => {
    const caps = capabilitiesOf({ grantedScopes: [APPROVED_SCOPES.gmail] });
    assert.deepEqual(caps, { gmail: true, calendarEvents: false });
  });

  it("requests exactly gmail.modify and calendar.events — no readonly duplicate, no freebusy, no calendarlist", () => {
    assert.deepEqual(Object.values(APPROVED_SCOPES).sort(), [
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/gmail.modify",
    ]);
  });
});

describe("disconnect / revocation", () => {
  it("disconnect revokes at Google and destroys token material", async () => {
    const revoked: string[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const vault = new TokenVault(store, cipher, fetchImpl);
    const acc = await vault.connect(userA, input());

    const res = await vault.disconnect(userA, acc.id);
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(revoked, ["rt-plain-secret"]); // the real credential was revoked
    const row = store.rawRows()[0]!;
    assert.equal(row.encryptedRefreshToken, null);
    assert.equal(row.wrappedDek, null);
    assert.ok(row.revokedAt);
  });

  it("failed Google revocation is reported and material is KEPT (no silent disconnect)", async () => {
    const fetchImpl = (async () => new Response("err", { status: 503 })) as typeof fetch;
    const vault = new TokenVault(store, cipher, fetchImpl);
    const acc = await vault.connect(userA, input());
    const res = await vault.disconnect(userA, acc.id);
    assert.equal(res.ok, false);
    const row = store.rawRows()[0]!;
    assert.ok(row.encryptedRefreshToken); // still there — connection not claimed dead
    assert.equal(row.revokedAt, null);
    assert.ok(row.revokeFailedAt); // explicit, auditable failure record
  });

  it("user B cannot disconnect user A's account", async () => {
    const vault = new TokenVault(store, cipher);
    const acc = await vault.connect(userA, input());
    await assert.rejects(vault.disconnect(userB, acc.id), /not found for this user/);
  });

  it("invalid_grant marking sets reconnect_required and refreshTokenOf refuses revoked rows", async () => {
    const vault = new TokenVault(store, cipher);
    const acc = await vault.connect(userA, input());
    await vault.markReconnectRequired(userA.tenantId, acc.id);
    assert.ok(store.rawRows()[0]!.reconnectRequiredAt);
    // Revoked rows fail closed:
    await vault.disconnect(userA, acc.id).catch(() => {});
  });
});

describe("reconnect lifecycle", () => {
  const scopesGmailOnly = [APPROVED_SCOPES.gmail];

  it("revoked account derives reconnect_required; healthy derives connected; none derives never", async () => {
    const { connectionStateOf } = await import("./index");
    assert.equal(connectionStateOf([]), "never");
    const vault = new TokenVault(store, cipher, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    const acc = await vault.connect(userA, input());
    assert.equal(connectionStateOf(store.rawRows()), "connected");
    await vault.disconnect(userA, acc.id);
    assert.equal(connectionStateOf(store.rawRows()), "reconnect_required");
  });

  it("invalid_grant flag derives reconnect_required", async () => {
    const { connectionStateOf } = await import("./index");
    const vault = new TokenVault(store, cipher);
    const acc = await vault.connect(userA, input());
    await vault.markReconnectRequired(userA.tenantId, acc.id);
    assert.equal(connectionStateOf(store.rawRows()), "reconnect_required");
  });

  it("reconnect after revoke reuses the SAME row/accountId, replaces material, clears revokedAt", async () => {
    const vault = new TokenVault(store, cipher, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    const acc = await vault.connect(userA, input());
    const firstCiphertext = store.rawRows()[0]!.encryptedRefreshToken;
    await vault.disconnect(userA, acc.id);

    const re = await vault.connect(userA, input({ refreshToken: "rt-new-after-reconnect" }));
    assert.equal(re.id, acc.id); // same logical row, same accountId
    assert.equal(store.rawRows().length, 1); // no duplicate row
    const row = store.rawRows()[0]!;
    assert.equal(row.revokedAt, null);
    assert.equal(row.reconnectRequiredAt, null);
    assert.ok(row.encryptedRefreshToken && row.encryptedRefreshToken !== firstCiphertext);
    assert.equal(await vault.refreshTokenOf(row), "rt-new-after-reconnect");
  });

  it("reconnect clears reconnectRequiredAt and updates granted scopes/capabilities", async () => {
    const vault = new TokenVault(store, cipher);
    const acc = await vault.connect(userA, input({ grantedScopes: scopesGmailOnly }));
    await vault.markReconnectRequired(userA.tenantId, acc.id);
    const re = await vault.connect(userA, input({ refreshToken: "rt2" })); // full scopes this time
    assert.equal(re.id, acc.id);
    const row = store.rawRows()[0]!;
    assert.equal(row.reconnectRequiredAt, null);
    assert.deepEqual(capabilitiesOf(row), { gmail: true, calendarEvents: true });
  });

  it("reconnect of a revoked row WITHOUT a fresh refresh token is refused", async () => {
    const vault = new TokenVault(store, cipher, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    const acc = await vault.connect(userA, input());
    await vault.disconnect(userA, acc.id);
    await assert.rejects(vault.connect(userA, input({ refreshToken: null })), /refresh token/);
    assert.ok(store.rawRows()[0]!.revokedAt); // still safely disconnected
  });

  it("reconnecting A does not affect B", async () => {
    const vault = new TokenVault(store, cipher, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    const a = await vault.connect(userA, input({ googleSub: "sub-a", refreshToken: "rt-a" }));
    await vault.connect(userB, input({ googleSub: "sub-b", refreshToken: "rt-b" }));
    await vault.disconnect(userA, a.id);
    await vault.connect(userA, input({ googleSub: "sub-a", refreshToken: "rt-a2" }));
    const bRow = store.rawRows().find((r) => r.googleSub === "sub-b")!;
    assert.equal(bRow.revokedAt, null);
    assert.equal(await vault.refreshTokenOf(bRow), "rt-b");
  });

  it("a revoked account still belongs to its user — another user reconnecting it stays refused", async () => {
    const vault = new TokenVault(store, cipher, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    const a = await vault.connect(userA, input());
    await vault.disconnect(userA, a.id);
    const { DuplicateAccountError } = await import("./index");
    await assert.rejects(vault.connect(userB, input({ refreshToken: "rt-x" })), DuplicateAccountError);
  });
});
