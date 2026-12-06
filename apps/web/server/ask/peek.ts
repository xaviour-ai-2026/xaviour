/**
 * ASK XAVIOUR — Quick Peek: bounded detail for a tapped card, no new turn and no
 * change to the conversation frame. Reads what is held / the index / cards; at
 * most one bounded thread fetch. Verification codes are masked unless revealed.
 */
import type { AskPeek } from "@xaviour/core/schemas";
import type { GoogleAccountContext } from "../google/accountContext";
import type { AuthenticatedUser } from "../identity";
import { getSnapshot, readState, revealSignalValue } from "../pipeline/store";
import { gatherFacts } from "./context";
import type { AskTarget } from "./resolve";
import { gmailUrl, pullThread } from "./thread";
import { tr } from "../i18n/context";

/** Mask verification/security codes (4–8 digits near "code"/"OTP"/"verification") unless explicitly revealed. */
function maskCodes(text: string, subject: string, allowedCode: string | null): { text: string; hasCode: boolean } {
  const codeContext = /\b(code|otp|one[- ]?time|verification|verify|passcode|pin)\b/i.test(`${subject} ${text}`);
  if (!codeContext) return { text, hasCode: false };
  let hasCode = false;
  const out = text.replace(/(?<![\d-])\d{4,8}(?![\d-])/g, (m) => { hasCode = true; return allowedCode === m ? m : "•".repeat(m.length); });
  return { text: out, hasCode };
}
const cleanText = (b: string) => b.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

/** Quick Peek payload for a card. Reads what is held / the index / cards; at most one bounded thread fetch. Does not touch the frame. */
export async function peekObject(user: AuthenticatedUser, ctx: GoogleAccountContext, conversationId: string, kind: string, id: string, reveal = false): Promise<AskPeek> {
  const snap = await getSnapshot(user, ctx);
  const { index } = readState(user);
  const myEmail = snap.user.fullName;
  void conversationId;
  const gmail = (threadId: string) => gmailUrl(threadId);
  if (kind === "person") {
    const p = snap.people.find((x) => x.personId === id) ?? snap.people.find((x) => x.email?.toLowerCase() === id.toLowerCase());
    const target: AskTarget | undefined = p ? { label: p.name, emails: p.email ? [p.email.toLowerCase()] : [], domain: p.domain, personId: p.personId, matchedBy: "person" } : id.includes("@") ? { label: id, emails: [id.toLowerCase()], matchedBy: "sender" } : undefined;
    const f = target ? await gatherFacts(target, { fetchBodies: false, myEmail, ctx, user }) : undefined;
    return { kind: "person", id, title: target?.label ?? id, subtitle: [p?.company, p?.messageCount ? tr().answers.peek.messages(p.messageCount) : undefined, p?.lastSeenAt ? tr().answers.peek.last(p.lastSeenAt.slice(0, 10)) : undefined].filter(Boolean).join(" · "), summary: p?.narrative ?? tr().answers.peek.noCard, excerpt: (p?.facts ?? []).slice(0, 3).map((x) => `${x.label}: ${x.value}`).join(" · "), revealed: true, hasCode: false, related: (f?.threads ?? []).slice(0, 5).map((t) => ({ id: t.messages[0]!.id, from: t.messages[0]!.from, at: t.lastAt, subject: t.subject || tr().answers.thread.noSubject })), threadId: f?.threads[0]?.threadId, openUrl: f?.threads[0] ? gmail(f.threads[0].threadId) : undefined };
  }
  if (kind === "waiting") {
    const w = snap.waiting.find((x) => x.waitingId === id);
    if (!w) return { kind: "waiting", id, title: tr().answers.peek.noLongerWaiting, subtitle: "", summary: tr().answers.peek.mayHaveResolved, excerpt: "", revealed: true, hasCode: false, related: [] };
    return { kind: "waiting", id, title: w.subject, subtitle: `${w.counterpart.name} · ${tr().answers.peek.since(w.waitingSince.slice(0, 10))} · ${w.state}`, summary: w.narrative, excerpt: w.softReview ? tr().answers.peek.softReview(w.softReview.days) : w.nextStep?.description ?? "", revealed: true, hasCode: false, related: [], threadId: w.sourceRef.providerConversationId, openUrl: gmail(w.sourceRef.providerConversationId) };
  }
  if (kind === "decision") {
    const d = snap.decisions.find((x) => x.decisionId === id);
    if (!d) return { kind: "decision", id, title: tr().answers.peek.noLongerToday, subtitle: "", summary: tr().answers.peek.askReview, excerpt: "", revealed: true, hasCode: false, related: [] };
    return { kind: "decision", id, title: d.headline, subtitle: `${d.company ?? d.person.name} · ${d.sourceRef.receivedAt.slice(0, 10)} · ${d.state}`, summary: d.narrative, excerpt: [d.context, ...(d.facts ?? []).slice(0, 3).map((x) => `${x.label}: ${x.value}`)].filter(Boolean).join(" · "), revealed: true, hasCode: false, related: (d.related ?? []).slice(0, 4).map((x) => ({ id: x.providerMessageId, from: x.label, at: x.receivedAt, subject: x.subject })), threadId: d.sourceRef.providerConversationId, openUrl: gmail(d.sourceRef.providerConversationId) };
  }
  // thread / message / reservation / event
  const msg = index.find((m) => m.id === id);
  const threadId = msg?.threadId ?? id;
  const f = await gatherFacts(undefined, { fetchBodies: false, myEmail, ctx, user }); f.threads = [];
  await pullThread(ctx, f, threadId, myEmail, user);
  const t = f.threads[0];
  if (!t) return { kind: "message", id, title: tr().answers.peek.notIndexed, subtitle: "", summary: tr().answers.peek.removedOrOld, excerpt: "", revealed: true, hasCode: false, related: [] };
  const focusMsg = t.messages.find((m) => m.id === id) ?? t.messages[0]!;
  const body = focusMsg.body ? cleanText(focusMsg.body) : "";
  const allowedCode = reveal ? await revealSignalValue(user, `s-${focusMsg.id}`) : null;
  const masked = maskCodes(body.slice(0, 600), t.subject, allowedCode);
  const others = t.messages.filter((m) => m.id !== focusMsg.id).slice(0, 5);
  const k = (["reservation", "event", "thread", "message"].includes(kind) ? kind : "message") as AskPeek["kind"];
  return {
    kind: k, id, title: maskCodes(t.subject, t.subject, allowedCode).text || "(no subject)", subtitle: `${focusMsg.from} · ${focusMsg.at.slice(0, 10)}`,
    summary: `${t.messages.length} message${t.messages.length === 1 ? "" : "s"} in this conversation${others.length ? `, ${others.filter((m) => m.mine).length ? "including yours" : "all from them"}` : ""}.${masked.hasCode && !allowedCode ? " A code is masked below — reveal it only if you need it." : ""}`,
    excerpt: masked.text ? `${masked.text}${body.length > 600 ? "…" : ""}` : "(body not held — open the original)", revealed: !!allowedCode || !masked.hasCode, hasCode: masked.hasCode,
    related: others.map((m) => ({ id: m.id, from: m.from, at: m.at, subject: maskCodes(t.subject, t.subject, null).text, excerpt: m.body ? maskCodes(cleanText(m.body).slice(0, 140), t.subject, null).text : undefined })),
    threadId, openUrl: gmail(threadId),
  };
}
