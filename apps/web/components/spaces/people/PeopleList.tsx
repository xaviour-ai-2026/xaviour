"use client";

import { useState } from "react";
import type { Person } from "@xaviour/core/schemas";
import { useT } from "@/lib/i18n/client";
import { lastSeen, stateChip } from "./PeopleSpace";

type Filter = "all" | "favourite" | "frequent" | "waiting" | "attention";
const FILTERS: Filter[] = ["all", "favourite", "frequent", "waiting", "attention"];

/** List mode (optional): fast scanning with lightweight filters. Open → back to Universe. */
export function PeopleList({ people, query, onOpen }: { people: Person[]; query: string; onOpen: (p: Person) => void }) {
  const [filter, setFilter] = useState<Filter>("all");
  const { t } = useT();
  const l = t.people.list;
  const q = query.trim().toLowerCase();
  const rows = people
    .filter((p) =>
      filter === "all" ? true
      : filter === "favourite" ? p.favourite
      : filter === "frequent" ? (p.shelves ?? []).includes("frequent")
      : filter === "waiting" ? p.openState === "waiting"
      : p.openState === "attention")
    .filter((p) => !q || `${p.name} ${p.email ?? ""} ${p.company ?? ""} ${(p.topics ?? []).join(" ")}`.toLowerCase().includes(q))
    .sort((a, b) => (b.strength ?? 0) - (a.strength ?? 0));

  return (
    <section className="mx-auto w-full max-w-[var(--stage-max-w)] rounded-[26px] border border-line bg-white/85 p-[18px] shadow-[0_18px_52px_rgba(25,29,35,.07)]">
      <div className="mb-3 px-1 text-[10px] font-[800] uppercase tracking-[.14em] text-faint">{l.title}</div>
      <div className="mb-3 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button key={f} type="button" onClick={() => setFilter(f)} className={`rounded-full border px-3 py-2 text-[11px] font-[750] ${filter === f ? "border-[#dae7ff] bg-[#edf4ff] text-[#235bc8]" : "border-line bg-white text-muted"}`}>{l.filters[f]}</button>
        ))}
      </div>
      {rows.length === 0 && <p className="mb-0 px-2 py-8 text-center text-[13px] text-muted">{l.empty}</p>}
      <div>
        {rows.map((p) => {
          const st = stateChip(p, t);
          return (
            <div key={p.personId} className="grid grid-cols-[44px_1.4fr_.9fr_.9fr_.9fr_auto] items-center gap-3 border-t border-line px-2 py-3 first:border-t-0 hover:bg-[#fafbfe] max-[720px]:grid-cols-[40px_1fr_auto]">
              <span className="grid h-10 w-10 place-items-center rounded-[14px] bg-paper-2 text-[12px] font-[800]">{p.initials}</span>
              <span className="min-w-0"><b className="block truncate text-[13px]">{p.name}</b><span className="block truncate text-[11px] text-muted">{p.company ?? p.email}</span></span>
              <span className="text-[11px] text-muted max-[720px]:hidden">{lastSeen(p, t)}<br />{l.messages(p.messageCount ?? 0)}</span>
              <span className="max-[720px]:hidden"><span className="text-[11px] text-muted">{l.strength(p.strength ?? 0)}</span><span className="mt-1 block h-[7px] overflow-hidden rounded-full bg-paper-2"><i className="block h-full bg-[linear-gradient(90deg,#91b3ff,#2868f0)]" style={{ width: `${p.strength ?? 0}%` }} /></span></span>
              <span className={`justify-self-start rounded-full px-2 py-[5px] text-[10px] font-[800] max-[720px]:hidden ${st.cls}`}>{p.openState === "waiting" ? l.waitingOnThem : st.label}</span>
              <button type="button" onClick={() => onOpen(p)} className="h-8 rounded-[11px] border border-line bg-white px-3 text-[11px] font-[800] text-ink-2">{l.open}</button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
