/**
 * Shared harness for the Phase 3 action-engine tests. TEST-ONLY: it is never
 * imported by runtime code.
 *
 * It gives every suite the same honest substrate:
 *  - real local Postgres (so RLS, FKs and the unique idempotency index are the
 *    thing under test, not a mock of them);
 *  - real vault/broker/crypto wiring with an injected KEK, so accounts hold
 *    genuinely encrypted refresh tokens;
 *  - a fake Google reachable only through global fetch, whose mailbox is keyed
 *    BY ACCESS TOKEN — so "message belongs to another account" is enforced the
 *    way it is in production, not by a convenient assertion.
 * Mutating calls are counted, which is how the idempotency suites prove that a
 * duplicate produced exactly one external call.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { injectKekForTests, getTokenCipher } from "../crypto";
import { injectSecretProviderForTests, type SecretKey, type SecretProvider } from "../secrets";
import type { AuthenticatedUser } from "../identity";
import { APPROVED_SCOPES, TokenVault, injectVaultForTests } from "../vault";
import { PgGoogleAccountStore } from "../vault/pgStore";
import { TokenBroker } from "../google/tokenBroker";
import { injectBrokerForTests } from "../google/accountContext";

const ADMIN_URL = process.env.XAVIOUR_LOCAL_DATABASE_URL ?? "postgres://localhost:5432/xaviour_local";

export interface FakeMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  /** Phase C: emit a List-Unsubscribe header (bulk-mail signal the Tidy gate reads). */
  listUnsubscribe?: boolean;
}

/**
 * Failure modes for the next batchModify (Phase C adds the two "it happened, the reply did not"):
 *  - network:          throws before touching the mailbox (outcome unknown to the caller, nothing applied)
 *  - applied-then-network: applies every id, then throws (outcome unknown, everything applied)
 *  - { partial: n }:   applies the first n ids, then throws (outcome unknown, partly applied)
 */
export type MutationFailure = "network" | "applied-then-network" | { partial: number };

export interface FakeDraft {
  id: string;
  threadId: string;
  raw: string;
  /** Headers decoded from the raw MIME at create time (what getDraft reads). */
  to: string;
  cc: string;
  subject: string;
}

export interface FakeMailbox {
  messages: Map<string, FakeMessage>;
  labels: Map<string, string>; // name → id
  drafts: FakeDraft[];
  /** Drafts that were sent via drafts.send, in order. */
  sent: { draftId: string; messageId: string; threadId: string }[];
}

/** One event on the fake primary calendar — what events.insert stored. */
export interface FakeEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  attendees: string[];
  /** The `sendUpdates` query value Google was asked for ("all" = invitations emailed). */
  sendUpdates: string | null;
}

export interface Counters {
  batchModify: number;
  /** messages.trash + messages.untrash calls (release 110). */
  trash: number;
  draftsCreate: number;
  draftsSend: number;
  /** Calendar events.insert attempts (a 409 replay still counts as an attempt). */
  eventsInsert: number;
  tokenRefresh: number;
}

/** Decode the base64url RFC822 payload and pull one header value. */
function rawHeader(raw: string, name: string): string {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const head = text.split("\r\n\r\n")[0] ?? "";
  const line = head.split("\r\n").find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line ? line.slice(name.length + 1).trim() : "";
}

export interface TestAccount {
  user: AuthenticatedUser;
  accountId: string;
  email: string;
  refreshToken: string;
  mailbox: FakeMailbox;
  /** The account's fake primary calendar, keyed by the same bearer token as the mailbox. */
  calendar: FakeEvent[];
}

export interface Harness {
  admin: Pool;
  counters: Counters;
  /** Force the next mutating Gmail call to fail (network-style, outcome unknown). */
  failNextMutation: (mode: MutationFailure | null) => void;
  /** The next messages.trash / untrash call for this id fails: before reaching Gmail, or after it took effect. */
  failTrash: (id: string, mode: "network" | "applied-then-network") => void;
  /** Phase C: the inventory listing rejects this page token with a 400 (a cursor Gmail no longer accepts). */
  rejectPageToken: (token: string | null) => void;
  accountFor: (refreshToken: string) => TestAccount | undefined;
  newMessage: (acc: TestAccount, m: Partial<FakeMessage> & { id: string }) => FakeMessage;
  cleanup: () => Promise<void>;
}

class FakeSecrets implements SecretProvider {
  async get(k: SecretKey) {
    if (k === "google_oauth_client_id") return "test-client-id";
    if (k === "google_oauth_client_secret") return "test-client-secret";
    return null;
  }
  async set() {}
}

const PRODUCT_TABLES = [
  "action_executions", "action_confirmations", "action_proposals",
  "pending_decisions", "decisions", "action_audit", "learned_rules",
  "sender_profiles", "message_refs", "sync_state", "actionable_states",
];

/** Remove every row belonging to the given test tenants (FK-safe order). */
export async function wipeTenants(admin: Pool, tenants: string[]): Promise<void> {
  for (const t of PRODUCT_TABLES) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id = ANY($1)`, [tenants]);
  }
  await admin.query(`DELETE FROM google_accounts WHERE tenant_id = ANY($1)`, [tenants]);
  await admin.query(`DELETE FROM users WHERE tenant_id = ANY($1)`, [tenants]);
  await admin.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenants]);
}

export interface HarnessOptions {
  /** Tenant/user pairs to provision, each with one connected Google account. */
  accounts: { tenantId: string; userId: string; sub: string; scopes?: string[] }[];
}

/**
 * Provision tenants/users/accounts and install the fake Google. Returns the
 * harness plus the created accounts in the same order as `options.accounts`.
 */
export async function createHarness(options: HarnessOptions): Promise<{ harness: Harness; accounts: TestAccount[] }> {
  injectKekForTests(randomBytes(32));
  injectSecretProviderForTests(new FakeSecrets());

  const admin = new Pool({ connectionString: ADMIN_URL, max: 3 });
  const tenants = [...new Set(options.accounts.map((a) => a.tenantId))];
  await wipeTenants(admin, tenants);
  for (const t of tenants) await admin.query(`INSERT INTO tenants (id) VALUES ($1)`, [t]);
  for (const a of options.accounts) {
    await admin.query(`INSERT INTO users (tenant_id, id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [a.tenantId, a.userId]);
  }

  const counters: Counters = { batchModify: 0, draftsCreate: 0, draftsSend: 0, eventsInsert: 0, tokenRefresh: 0, trash: 0 };
  const byRefreshToken = new Map<string, TestAccount>();
  const byAccessToken = new Map<string, TestAccount>();
  let failMode: MutationFailure | null = null;
  /** Release 111: a fault for the next trash/untrash call on one message id. */
  const trashFaults = new Map<string, "network" | "applied-then-network">();
  let rejectedToken: string | null = null;

  const originalFetch = globalThis.fetch;

  /** The fake Google. Mailbox selection is by bearer token = account binding. */
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      counters.tokenRefresh++;
      const rt = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      const acc = byRefreshToken.get(rt);
      if (!acc) return json({ error: "invalid_grant" }, 400);
      const at = `at-${rt}`;
      byAccessToken.set(at, acc);
      return json({ access_token: at, expires_in: 3600 });
    }
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) return json({});

    if (url.includes("googleapis.com/calendar/v3/calendars/primary/events")) {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      const acc = byAccessToken.get(auth.replace("Bearer ", ""));
      if (!acc) return json({ error: "unauthorized" }, 401);
      const u = new URL(url);
      const tail = u.pathname.split("/calendars/primary/events")[1] ?? "";
      if (init?.method === "POST") {
        counters.eventsInsert++;
        if (failMode === "network") { failMode = null; throw new TypeError("fetch failed"); }
        const body = JSON.parse(String(init.body)) as { id?: string; summary: string; start: { dateTime: string }; end: { dateTime: string }; attendees?: { email: string }[] };
        if (!body.id || !/^[0-9a-v]{5,1024}$/.test(body.id)) return json({ error: "invalid id" }, 400);
        if (acc.calendar.some((e) => e.id === body.id)) return json({ error: "The requested identifier already exists." }, 409);
        if (Date.parse(body.end.dateTime) <= Date.parse(body.start.dateTime)) return json({ error: "The specified time range is empty." }, 400);
        const ev: FakeEvent = { id: body.id, summary: body.summary, start: body.start.dateTime, end: body.end.dateTime, attendees: (body.attendees ?? []).map((a) => a.email), sendUpdates: u.searchParams.get("sendUpdates") };
        acc.calendar.push(ev);
        return json({ id: ev.id, htmlLink: `https://calendar.google.com/event?eid=${ev.id}`, status: "confirmed" });
      }
      if (tail.startsWith("/")) {
        const ev = acc.calendar.find((e) => e.id === decodeURIComponent(tail.slice(1)));
        return ev ? json({ id: ev.id, htmlLink: `https://calendar.google.com/event?eid=${ev.id}` }) : json({ error: "not found" }, 404);
      }
      return json({ items: acc.calendar.map((e) => ({ id: e.id, summary: e.summary, start: { dateTime: e.start }, end: { dateTime: e.end }, attendees: e.attendees.map((email) => ({ email })) })) });
    }

    if (url.includes("gmail.googleapis.com")) {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      const acc = byAccessToken.get(auth.replace("Bearer ", ""));
      if (!acc) return json({ error: "unauthorized" }, 401);
      const box = acc.mailbox;
      const path = url.split("/gmail/v1/users/me")[1] ?? "";

      if (path.startsWith("/labels") && init?.method === "POST") {
        const name = (JSON.parse(String(init.body)) as { name: string }).name;
        const id = box.labels.get(name) ?? `Label_${box.labels.size + 1}`;
        box.labels.set(name, id);
        return json({ id, name });
      }
      if (path.startsWith("/labels")) {
        return json({ labels: [...box.labels].map(([name, id]) => ({ id, name })) });
      }
      // Release 110: Gmail's Trash. trash adds TRASH and takes the message out of the inbox; untrash only removes TRASH.
      const tr = /^\/messages\/([^/?]+)\/(trash|untrash)$/.exec(path);
      if (tr && init?.method === "POST") {
        counters.trash++;
        if (failMode === "network") { failMode = null; throw new TypeError("fetch failed"); }
        const tid = decodeURIComponent(tr[1]!), fault = trashFaults.get(tid);
        if (fault) trashFaults.delete(tid);
        if (fault === "network") throw new TypeError("fetch failed");               // never reached Gmail
        const m = box.messages.get(tid);
        if (!m) return json({ error: "not found" }, 404);
        const set = new Set(m.labelIds);
        if (tr[2] === "trash") { set.add("TRASH"); set.delete("INBOX"); } else set.delete("TRASH");
        m.labelIds = [...set];
        if (fault === "applied-then-network") throw new TypeError("fetch failed");   // it happened; the reply never came
        return json({ id: m.id, labelIds: m.labelIds });
      }
      if (path.startsWith("/messages/batchModify")) {
        counters.batchModify++;
        if (failMode === "network") { failMode = null; throw new TypeError("fetch failed"); }
        const body = JSON.parse(String(init?.body)) as { ids: string[]; addLabelIds: string[]; removeLabelIds: string[] };
        const mode = failMode; failMode = null;
        const applyTo = mode === "applied-then-network" ? body.ids : typeof mode === "object" && mode ? body.ids.slice(0, mode.partial) : body.ids;
        for (const id of applyTo) {
          const m = box.messages.get(id);
          if (!m) continue;
          const set = new Set(m.labelIds);
          for (const l of body.addLabelIds ?? []) set.add(l);
          for (const l of body.removeLabelIds ?? []) set.delete(l);
          m.labelIds = [...set];
        }
        if (mode) throw new TypeError("fetch failed"); // the write landed (fully or partly); the reply never did
        return new Response(null, { status: 204 });
      }
      // Inventory listing (Phase C): every message, newest id order, paged by a numeric offset token.
      if (path.startsWith("/messages?")) {
        const q = new URLSearchParams(path.slice("/messages?".length));
        const token = q.get("pageToken");
        if (token && token === rejectedToken) return json({ error: { code: 400, message: "Invalid pageToken" } }, 400);
        const all = [...box.messages.keys()];
        const start = token ? Number(token.replace("p", "")) : 0;
        const size = Number(q.get("maxResults") ?? 100);
        const page = all.slice(start, start + size);
        const next = start + size < all.length ? `p${start + size}` : undefined;
        return json({ messages: page.map((id) => ({ id, threadId: box.messages.get(id)!.threadId })), nextPageToken: next, resultSizeEstimate: all.length });
      }
      if (path.startsWith("/drafts/send")) {
        counters.draftsSend++;
        if (failMode === "network") { failMode = null; throw new TypeError("fetch failed"); }
        const body = JSON.parse(String(init?.body)) as { id: string };
        const i = box.drafts.findIndex((d) => d.id === body.id);
        if (i < 0) return json({ error: "not found" }, 404);
        const draft = box.drafts[i]!;
        box.drafts.splice(i, 1); // a sent draft is gone from Drafts
        const messageId = `sent-${draft.id}`;
        box.sent.push({ draftId: draft.id, messageId, threadId: draft.threadId });
        return json({ id: messageId, threadId: draft.threadId });
      }
      if (path.startsWith("/drafts/") && (!init?.method || init.method === "GET")) {
        const id = path.slice("/drafts/".length).split("?")[0]!;
        const d = box.drafts.find((x) => x.id === id);
        if (!d) return json({ error: "not found" }, 404);
        return json({
          id: d.id,
          message: {
            id: `msg-${d.id}`, threadId: d.threadId, snippet: "draft preview…",
            payload: { headers: [
              { name: "To", value: d.to },
              { name: "Cc", value: d.cc },
              { name: "Subject", value: d.subject },
            ] },
          },
        });
      }
      if (path.startsWith("/drafts")) {
        counters.draftsCreate++;
        if (failMode === "network") { failMode = null; throw new TypeError("fetch failed"); }
        const body = JSON.parse(String(init?.body)) as { message: { threadId?: string; raw: string } };
        const id = `draft-${box.drafts.length + 1}`;
        // A manual compose has no threadId — the fake, like Gmail, assigns one.
        const threadId = body.message.threadId ?? `thr-${id}`;
        box.drafts.push({
          id, threadId, raw: body.message.raw,
          to: rawHeader(body.message.raw, "To"),
          cc: rawHeader(body.message.raw, "Cc"),
          subject: rawHeader(body.message.raw, "Subject"),
        });
        return json({ id, message: { id: `msg-${id}`, threadId } });
      }
      if (path.startsWith("/threads/")) {
        const threadId = path.slice("/threads/".length).split("?")[0]!;
        const msgs = [...box.messages.values()].filter((m) => m.threadId === threadId);
        if (msgs.length === 0) return json({ error: "not found" }, 404);
        return json({
          messages: msgs.map((m) => ({
            id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: "1700000000000",
            payload: { headers: [
              { name: "From", value: m.from },
              { name: "To", value: m.to.join(", ") },
              { name: "Cc", value: m.cc.join(", ") },
              { name: "Subject", value: m.subject },
              { name: "Message-ID", value: `<${m.id}@mail.test>` },
            ] },
          })),
        });
      }
      if (path.startsWith("/messages/")) {
        const id = path.slice("/messages/".length).split("?")[0]!;
        const m = box.messages.get(id);
        if (!m) return json({ error: "not found" }, 404);
        return json({
          id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: "1700000000000",
          payload: { headers: [
            { name: "From", value: m.from },
            { name: "Subject", value: m.subject },
            ...(m.listUnsubscribe ? [{ name: "List-Unsubscribe", value: "<mailto:unsubscribe@example.com>" }] : []),
          ] },
        });
      }
      if (path.startsWith("/profile")) return json({ emailAddress: acc.email, historyId: "1" });
      return json({ error: `unhandled ${path}` }, 500);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  globalThis.fetch = fakeFetch;

  // Real vault + broker over the fake Google, so tokens are genuinely
  // encrypted/decrypted and account health is genuinely enforced.
  const cipher = await getTokenCipher();
  const vault = new TokenVault(new PgGoogleAccountStore(), cipher, fakeFetch);
  injectVaultForTests(vault);
  injectBrokerForTests(new TokenBroker(vault, fakeFetch));

  const accounts: TestAccount[] = [];
  for (const spec of options.accounts) {
    const user: AuthenticatedUser = { tenantId: spec.tenantId, userId: spec.userId, sessionId: `sess-${spec.userId}` };
    const refreshToken = `rt-${spec.sub}-${randomUUID().slice(0, 8)}`;
    const email = `${spec.sub}@example.com`;
    const rec = await vault.connect(user, {
      googleSub: spec.sub,
      email,
      refreshToken,
      grantedScopes: spec.scopes ?? Object.values(APPROVED_SCOPES),
    });
    const acc: TestAccount = {
      user,
      accountId: rec.id,
      email,
      refreshToken,
      mailbox: { messages: new Map(), labels: new Map(), drafts: [], sent: [] },
      calendar: [],
    };
    byRefreshToken.set(refreshToken, acc);
    accounts.push(acc);
  }

  const harness: Harness = {
    admin,
    counters,
    failNextMutation: (mode) => { failMode = mode; },
    failTrash: (id, mode) => { trashFaults.set(id, mode); },
    rejectPageToken: (token) => { rejectedToken = token; },
    accountFor: (rt) => byRefreshToken.get(rt),
    newMessage: (acc, m) => {
      const msg: FakeMessage = {
        threadId: m.threadId ?? m.id,
        labelIds: m.labelIds ?? ["INBOX", "UNREAD"],
        from: m.from ?? "sender@example.com",
        to: m.to ?? [acc.email],
        cc: m.cc ?? [],
        subject: m.subject ?? "Test subject",
        listUnsubscribe: m.listUnsubscribe,
        id: m.id,
      };
      acc.mailbox.messages.set(msg.id, msg);
      return msg;
    },
    cleanup: async () => {
      globalThis.fetch = originalFetch;
      injectVaultForTests(null as never);
      injectBrokerForTests(null);
      await wipeTenants(admin, tenants);
      await admin.end();
    },
  };

  return { harness, accounts };
}
