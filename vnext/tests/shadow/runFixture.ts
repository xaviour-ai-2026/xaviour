/**
 * A real shadow run over recorded Gmail fixtures, into the in-memory store: the mailbox, then a customer's new
 * question on the same thread. No network, no model (the stub reads), no database. Shared by the stored-system and the
 * durable-state tests, so both start from exactly what the shadow runner persists.
 */
import { GmailAdapter, type MessageMetadata } from "../../src/connectors/gmailAdapter.ts";
import { HttpGmailReadTransport, type RequestLogEntry } from "../../src/connectors/gmailTransport.ts";
import { StubModel } from "../../src/stubModel.ts";
import { MemoryShadowStore } from "../../src/shadow/memoryStore.ts";
import { classifyMetadata } from "../../src/shadow/prefilter.ts";
import { runOnce } from "../../src/shadow/runner.ts";
import type { StoredData } from "../../src/api/storedSystem.ts";
import { fullPath, gmailMessage, historyPage, historyPath, listPath, MAILBOX, MARTA, metadataScript, ScriptedFetch, SELF, type Script } from "../gmailFixtures.ts";

export const SESSION = { tenantId: "t-syn", userId: "u-sam" };
export const T0 = "2026-10-02T10:00:00.000Z";
export const at = (min: number) => Date.parse(T0) + min * 60_000;

export async function storedRun(): Promise<StoredData> {
  const store = new MemoryShadowStore();
  const pull = async (script: Script) => {
    const fetch = new ScriptedFetch(script);
    const requestLog: RequestLogEntry[] = [];
    const now = () => T0;
    const transport = new HttpGmailReadTransport({ token: async () => "tok-synthetic", fetchImpl: fetch.fetch, log: requestLog, sleep: async () => {}, now });
    const adapter = new GmailAdapter(transport, { tenantId: SESSION.tenantId, userId: SESSION.userId, accountId: "acc-syn", selfEmail: SELF, classify: classifyMetadata as (m: MessageMetadata) => string, now });
    const stub = new StubModel();
    await runOnce({ session: SESSION, accountId: "acc-syn", selfEmail: SELF, adapter, requestLog, store, now,
      read: async (text, tokens) => ({ out: stub.extract(text, tokens), usage: { modelClass: "small", modelId: "stub", purpose: "comm.understand", inputTokens: 10, outputTokens: 5, costUsd: 0.0001, latencyMs: 1, outcome: "ok" } }) });
  };
  const first: Script = { "/profile": [{ status: 200, body: { emailAddress: SELF, historyId: "5000" } }], [listPath()]: [{ status: 200, body: { messages: MAILBOX.map((m) => ({ id: m.id })) } }], ...metadataScript(MAILBOX) };
  for (const m of MAILBOX) first[fullPath(m.id)] = [{ status: 200, body: gmailMessage(m, "full") }];
  await pull(first);
  const later = { id: "m3", threadId: "th1", from: `Marta Vidal <${MARTA}>`, to: [SELF], subject: "Re: Data residency question REQ-4471", at: "2026-10-01T09:30:00.000Z", messageId: "<m3@caldera>", inReplyTo: "<s1@syncorp>", body: "Thanks Sam. Could you also confirm the backup location by Friday?" };
  await pull({ [historyPath("5000")]: [{ status: 200, body: historyPage(["m3"], "5001") }], ...metadataScript([later]), [fullPath("m3")]: [{ status: 200, body: gmailMessage(later, "full") }] });
  return { events: await store.loadEvents(), items: await store.loadItems(), evidence: await store.loadEvidence(), cursor: await store.loadCursor() };
}
