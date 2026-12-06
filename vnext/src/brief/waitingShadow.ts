/**
 * Waiting by silence, measured in the shadow (Brief phase 5, 16 Nov 2026). Nothing shown changes yet.
 * For every card the engine has as "waiting on someone else", the owner's newest message is compared with the
 * person's usual reply time (src/brief/senderStats.ts silenceOverdue: twice the usual, at least a day; three days
 * when there is no usual yet). The counts tell how often "silent longer than usual" would fire before it is shown.
 */
import { explainAttention } from "../attention.ts";
import type { Sys } from "../system.ts";
import { silenceOverdue } from "./senderStats.ts";

export interface WaitingCounts { waiting: number; withUsual: number; overdue: number; overdueWithoutUsual: number }

export function measureWaiting(sys: Sys, replyTimes: ReadonlyMap<string, number[]>, now: number): WaitingCounts {
  const c: WaitingCounts = { waiting: 0, withUsual: 0, overdue: 0, overdueWithoutUsual: 0 };
  for (const sit of sys.store.all(sys.session)) {
    if (explainAttention(sys, sit).reason !== "WAITING_ON_OTHER") continue;
    const mine = sys.correlator.eventsOf(sit.id).filter((e) => sys.graph.isSelf(e.meta.author)).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
    if (!mine) continue;
    c.waiting++;
    const people = mine.meta.participants.map((p) => p.toLowerCase()).filter((p) => !sys.graph.isSelf(p));
    const known = people.find((p) => (replyTimes.get(p)?.length ?? 0) >= 3);
    const v = silenceOverdue(mine.occurredAt, now, known ? replyTimes.get(known) : undefined);
    if (v.usualHours !== null) c.withUsual++;
    if (v.overdue) { if (v.usualHours !== null) c.overdue++; else c.overdueWithoutUsual++; }
  }
  return c;
}
