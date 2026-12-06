/**
 * XAV-71 (release 104): one CPU profile of the boot warm-up (data.ts warmPilot), logged as a short, content-free table:
 * the functions where the rebuild spends its time, by bundle file, line and column (the production bundle is minified,
 * so the position is what maps back to the source through the locally built .next of the same release). Function
 * names, file names and milliseconds only: no mail, no addresses, no values. Runs once per task start, around the
 * warm-up only; any failure just skips the table.
 */
import { Session } from "node:inspector/promises";

interface ProfileNode { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] }
interface Profile { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[] }

/** Run `work` under the CPU profiler and log its top functions (self and inclusive time). Returns what `work` returns. */
export async function withBootProfile<T>(work: () => Promise<T>): Promise<T> {
  let session: Session | null = null;
  try {
    session = new Session(); session.connect();
    await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 1000 }); await session.post("Profiler.start");
  } catch { try { session?.disconnect(); } catch { /* not connected */ } session = null; }   // never left half-started
  try { return await work(); } finally {
    if (session) {
      try { const { profile } = (await session.post("Profiler.stop")) as unknown as { profile: Profile }; console.log(`[vnext] boot profile ${summarise(profile)}`); }
      catch (e) { console.warn(`[vnext] boot profile skipped (${e instanceof Error ? e.name : typeof e})`); }
      finally { try { session.disconnect(); } catch { /* already gone */ } }
    }
  }
}

/** Top 12 by self time and top 12 by inclusive time, among app code (not node internals). Pure, for tests. */
export function summarise(p: Profile): string {
  const byId = new Map(p.nodes.map((n) => [n.id, n])), parent = new Map<number, number>();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const selfUs = new Map<number, number>();
  p.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + (p.timeDeltas[i] ?? 0)));
  const key = (n: ProfileNode) => `${n.callFrame.functionName || "?"}@${(n.callFrame.url.split("/").pop() || "?").slice(0, 40)}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber + 1}`;
  const app = (n: ProfileNode) => /\.next\/server|vnext|apps\/web/.test(n.callFrame.url);
  const self = new Map<string, number>(), total = new Map<string, number>();
  for (const [id, us] of selfUs) {
    const n = byId.get(id); if (!n) continue;
    if (app(n)) self.set(key(n), (self.get(key(n)) ?? 0) + us);
    const seen = new Set<string>();
    for (let x: number | undefined = id; x !== undefined; x = parent.get(x)) { const m = byId.get(x)!; if (!app(m)) continue; const k = key(m); if (!seen.has(k)) { seen.add(k); total.set(k, (total.get(k) ?? 0) + us); } }
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, us]) => `${Math.round(us / 1000)}ms ${k}`).join(" | ");
  return `self: ${top(self)} || total: ${top(total)}`;
}
