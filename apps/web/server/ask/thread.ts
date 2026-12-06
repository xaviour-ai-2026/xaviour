/**
 * ASK XAVIOUR — thread helpers shared by the orchestrator, object cards and Quick
 * Peek: pull one conversation (bounded, held bodies first, one read-only fetch)
 * into the facts, and lay its messages out as evidence without a model call.
 */
import { stripQuoted } from "../ai/draftContext";
import type { GoogleAccountContext } from "../google/accountContext";
import { heldMessages, loadThreadsFor } from "../pipeline/drafts";
import type { AuthenticatedUser } from "../identity";
import { readState } from "../pipeline/store";
import type { Answer } from "./answer";
import type { AskFacts } from "./context";
import { tr } from "../i18n/context";

export const gmailUrl = (threadId: string) => `https://mail.google.com/mail/u/0/#all/${threadId}`;

/** A thread in focus that isn't among the target's threads (e.g. a recalled booking): add it to the facts with held/fetched bodies (bounded). */
export async function pullThread(ctx: GoogleAccountContext, f: AskFacts, threadId: string, myEmail: string, user?: AuthenticatedUser): Promise<void> {
  const { index } = readState(user);
  const ms = index.filter((m) => m.threadId === threadId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 5);
  if (ms.length === 0) return;
  const have = new Set(heldMessages(user).map((m) => m.id));
  const missing = ms.filter((m) => !have.has(m.id)).map((m) => m.id);
  if (missing.length) await loadThreadsFor(ctx, missing.slice(0, 5), myEmail, user);
  const bodies = new Map(heldMessages(user).map((m) => [m.id, m]));
  f.threads.unshift({ threadId, subject: ms[0]!.subject, lastAt: ms[0]!.receivedAt, messages: ms.map((m) => ({ id: m.id, from: m.sentByMe ? "You" : m.fromName || m.fromEmail, fromEmail: m.fromEmail, at: m.receivedAt, mine: m.sentByMe, inbox: m.inInbox, body: bodies.get(m.id) ? stripQuoted(bodies.get(m.id)!.bodyText) : undefined })) });
  f.sources.push("thread in focus");
}

/** "Tell me more" without a model: the held messages of the thread in focus, who/when + a short excerpt each. */
export function evidenceTimeline(f: AskFacts, threadId?: string): Answer {
  const t = f.threads.find((x) => x.threadId === threadId) ?? f.threads[0];
  const x = tr().answers.thread;
  if (!t) return { lead: x.nothingHeld, prose: x.noMessages, grounding: "known", evidence: [] };
  // Decode the few HTML entities that survive text extraction (&#160; &amp; &nbsp;) so excerpts read cleanly.
  const clean = (b: string) => b.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
  const msgs = [...t.messages].sort((a, b) => a.at.localeCompare(b.at)).map((m) => ({ ...m, body: m.body ? clean(m.body) : m.body }));
  const ev = msgs.map((m) => ({ label: `${m.at.slice(0, 10)} · ${m.from}`, detail: m.body ? m.body.slice(0, 220) : "(body not held)" }));
  const others = f.threads.filter((x) => x.threadId !== t.threadId).slice(0, 3);
  const newest = msgs[msgs.length - 1];
  const excerpt = newest?.body ? newest.body.replace(/\s+/g, " ").slice(0, 240) : "";
  return { lead: x.lead(msgs.length, t.subject, newest ? `${newest.from}, ${newest.at.slice(0, 10)}` : null), objects: [{ kind: "thread", id: t.threadId, title: t.subject || x.noSubject, subtitle: `${newest?.from ?? ""} · ${t.lastAt.slice(0, 10)}`, meta: [x.msgCount(msgs.length)], threadId: t.threadId }], prose: `${excerpt ? `“${excerpt}${newest!.body!.length > 240 ? "…" : ""}” ` : ""}${others.length ? x.others(others.map((o) => `“${o.subject}” (${o.lastAt.slice(0, 10)})`).join(", ")) : ""}${msgs.length > 1 ? x.evidenceHint : ""}${x.canExplain}`, grounding: "known", evidence: ev, threadId: t.threadId };
}
