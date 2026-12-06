"use client";

import type { Person } from "@xaviour/core/schemas";
import { toggleAsk } from "@/components/ask/AskOverlay";
import { toast } from "@/components/ui/Toast";
import { useT } from "@/lib/i18n/client";
import { dict } from "@/lib/i18n";

/** The server writes this fact label in the snapshot's language — match it in either. */
const LATEST_THREAD_LABELS = new Set([dict("en").snapshot.people.latestThread, dict("es").snapshot.people.latestThread]);

const HEALTH_CLS = {
  healthy: "bg-green-soft text-green",
  cooling: "bg-amber-soft text-amber",
  overdue: "bg-red-soft text-red",
} as const;

/**
 * The focused relationship universe (UAT pass 2): the person at the hub with
 * five context nodes — Recent · Context · Topics · Commitments · Cadence — and
 * concrete actions. Every value is derived from local history and says so.
 */
export function PersonDetail({ person: p }: { person: Person }) {
  const { t } = useT();
  const d = t.people.detail;
  const health = { label: d.health[p.cadence.health], cls: HEALTH_CLS[p.cadence.health] };
  const first = p.name.split(" ")[0] ?? p.name;
  const kindLabel = p.kind === "person" ? d.kind.person : p.kind === "institution" ? d.kind.institution : p.kind === "service" ? d.kind.service : d.kind.organisation;
  const days = p.lastSeenAt ? Math.max(0, Math.floor((Date.now() - Date.parse(p.lastSeenAt)) / 864e5)) : null;
  const latest = p.facts.find((f) => LATEST_THREAD_LABELS.has(f.label));
  const commitments = p.openState === "waiting" ? d.commitments.waiting : p.openState === "attention" ? d.commitments.attention : d.commitments.none;
  const cadence = (p.messageCount ?? 0) >= 10 ? d.cadence.frequent : (p.messageCount ?? 0) >= 4 ? d.cadence.regular : d.cadence.occasional;
  const nodes = [
    { label: d.nodes.recent, value: latest ? `${latest.value.slice(0, 40)}${latest.value.length > 40 ? "…" : ""}` : "—", pos: "left-[6%] top-[14%]" },
    { label: d.nodes.context, value: p.company ?? (p.kind === "person" ? d.personalContact : kindLabel), pos: "right-[6%] top-[12%]" },
    { label: d.nodes.topics, value: (p.topics ?? []).length ? (p.topics ?? []).join(" · ") : d.notEnoughHistory, pos: "left-[6%] bottom-[14%]" },
    { label: d.nodes.commitments, value: commitments, pos: "right-[6%] bottom-[13%]" },
    { label: d.nodes.cadence, value: `${cadence}${p.repliedThreads ? d.replied(p.repliedThreads) : ""}`, pos: "left-1/2 top-[5%] -translate-x-1/2" },
  ];
  const ask = (q: string) => toggleAsk(q);

  return (
    <article className="min-h-[560px] rounded-[30px] border border-line bg-white/88 p-[26px_28px] shadow-card">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-[10px] font-[750] uppercase tracking-[.16em] text-blue">{d.eyebrow}</div>
          <h2 className="mb-0 mt-[6px] text-[clamp(28px,2.6vw,38px)] tracking-[-.045em]">{p.name}</h2>
          <p className="mb-0 mt-1 text-[13px] text-muted">{kindLabel}{p.company ? ` · ${p.company}` : ""} · {d.messages(p.messageCount ?? 0)} · {p.trustLabel}</p>
        </div>
        <span className={`whitespace-nowrap rounded-full px-[10px] py-[7px] text-[11px] font-[800] ${health.cls}`}>{health.label}</span>
      </div>
      <p className="mb-0 mt-5 text-[16px] leading-[1.5] text-ink-2">
        {days === null ? d.noHistory : days === 0 ? d.heardToday : d.lastHeard(days)} · {d.repliedIn(p.repliedThreads ?? 0)} · {commitments.toLowerCase()}.
      </p>

      <div className="relative mt-4 h-[290px] overflow-hidden rounded-[24px] border border-line bg-[radial-gradient(circle_at_center,rgba(63,111,240,.09),transparent_46%)]">
        <svg aria-hidden="true" className="absolute inset-0 h-full w-full">
          {[["16%", "23%"], ["84%", "21%"], ["16%", "80%"], ["84%", "79%"], ["50%", "14%"]].map(([x, y]) => (
            <line key={`${x}${y}`} x1="50%" y1="50%" x2={x} y2={y} stroke="#d9e1f4" strokeWidth="1.2" />
          ))}
        </svg>
        <div className="absolute left-1/2 top-1/2 grid h-[96px] w-[96px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[31px] bg-[linear-gradient(145deg,#111318,#343a47)] p-2 text-center text-[13px] font-[800] leading-tight text-white shadow-[0_18px_42px_rgba(18,28,50,.24)]">{first}</div>
        {nodes.map((n) => (
          <div key={n.label} className={`absolute max-w-[46%] rounded-[15px] border border-[#dfe6f7] bg-white p-[9px_12px] shadow-[0_8px_22px_rgba(19,31,55,.08)] ${n.pos}`}>
            <b className="block text-[12px]">{n.label}</b>
            <span className="block truncate text-[10.5px] text-muted">{n.value}</span>
          </div>
        ))}
      </div>

      <div className="mt-[18px] flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => ask(d.askSummarize(p.name, p.email ?? null))} className="h-[42px] rounded-[14px] border-0 bg-ink px-4 text-[12px] font-[750] text-white">{d.summarize}</button>
        <button type="button" onClick={() => ask(d.askWaiting(p.name))} className="h-[42px] rounded-[14px] border border-line bg-white px-4 text-[12px] font-[700] text-ink-2">{d.waitingOn}</button>
        <button type="button" onClick={() => ask(d.askRecent(p.name))} className="h-[42px] rounded-[14px] border border-line bg-white px-4 text-[12px] font-[700] text-ink-2">{d.recentConversations}</button>
        <button type="button" onClick={() => ask(d.askFind(p.name))} className="h-[42px] rounded-[14px] border border-line bg-white px-4 text-[12px] font-[700] text-ink-2">{d.findMessage}</button>
        <button type="button" onClick={() => toast(d.correctToast)} className="h-[42px] rounded-[14px] border border-line bg-white px-4 text-[12px] font-[700] text-muted">{d.correct}</button>
      </div>
      {p.email && <p className="mb-0 mt-3 text-[10.5px] text-faint">{d.derived(p.email)}</p>}
    </article>
  );
}
