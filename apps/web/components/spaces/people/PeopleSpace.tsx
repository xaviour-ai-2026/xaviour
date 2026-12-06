"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Person } from "@xaviour/core/schemas";
import { CardTransition } from "@/components/ui/CardTransition";
import { HeroLine } from "@/components/ui/HeroLine";
import { toast } from "@/components/ui/Toast";
import type { DataProvider } from "@/lib/data/provider";
import { useData, useProviderQuery } from "@/lib/data/useData";
import { dict, type Dict } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { PersonDetail } from "./PersonDetail";
import { PeopleList } from "./PeopleList";

/**
 * People (UAT pass 2 — locked): a relationship memory system, not a directory.
 *  · Universe (default): me at the centre, a handful of the strongest relationships
 *    around me on a ring (never overlapping); a favourites strip underneath.
 *  · Search is a launcher: typing replaces the node area with ≤8 ranked matches;
 *    clicking one clears the search and makes that person the focus.
 *  · List: optional fast scanning with lightweight filters; Open returns to Universe.
 * Everything shown is derived locally from history — no enrichment.
 */
export function PeopleSpace() {
  const data = useData();
  const { t } = useT();
  const s = t.people.space;
  const people = useProviderQuery(useCallback((d: DataProvider) => d.getPeople(), []));
  const [mode, setMode] = useState<"universe" | "list">("universe");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Person[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [extra, setExtra] = useState<Person[]>([]); // people focused from search/list, not in the default set

  useEffect(() => {
    if (query.trim().length < 2) { setResults(null); return; }
    const t = setTimeout(() => { void data.searchPeople(query).then(setResults); }, 200);
    return () => clearTimeout(t);
  }, [data, query]);

  const list = people ?? [];
  const all = useMemo(() => [...list, ...extra.filter((e) => !list.some((p) => p.personId === e.personId))], [list, extra]);
  const selected = all.find((p) => p.personId === selectedId) ?? list[0];
  const orbit = list.slice(0, 7); // the entry point, not the database
  const favourites = list.filter((p) => p.favourite).slice(0, 4);

  const focus = useCallback((p: Person, note?: string) => {
    setExtra((x) => (x.some((e) => e.personId === p.personId) ? x : [...x, p]));
    setSelectedId(p.personId);
    setQuery(""); setResults(null); setMode("universe");
    if (note) toast(note);
  }, []);

  return (
    <>
      <div className="mx-auto mb-[18px] grid w-full max-w-[var(--stage-max-w)] grid-cols-[1fr_auto] items-end gap-[34px] max-[960px]:grid-cols-1">
        <div>
          <div data-se="eyebrow" className="mb-2 text-[11.5px] font-[640] tracking-[.012em] text-muted">{s.eyebrow}</div>
          <h1 data-se="hero" className="m-0 max-w-[850px] text-[length:var(--type-hero)] font-[695] leading-[.985] tracking-[-.06em]">
            <HeroLine lead={s.heroLead} accent={s.heroAccent} />
          </h1>
          <p data-se="copy" className="mb-0 mt-[var(--rhythm-hero-copy-mt)] max-w-[720px] text-[16px] leading-[1.5] text-muted">
            {s.copy}
          </p>
        </div>
        <div data-se="chip" className="min-w-[128px] rounded-[18px] border border-line bg-white/63 p-[14px_15px] text-right shadow-[0_6px_20px_rgba(29,32,38,.05)] backdrop-blur-[20px] max-[960px]:hidden">
          <strong className="block text-2xl font-bold leading-none tracking-[-.045em]">{list.length}</strong>
          <span className="mt-[7px] block text-[10px] font-[650] uppercase tracking-[.075em] text-muted">{s.countLabel}</span>
        </div>
      </div>

      <div className="mx-auto mb-4 flex w-full max-w-[var(--stage-max-w)] gap-3 max-[720px]:flex-wrap">
        <label className="flex flex-1 items-center gap-[10px] rounded-[18px] border border-line bg-white/85 px-4 shadow-[0_6px_20px_rgba(29,32,38,.05)]">
          <span className="text-muted">⌕</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={s.searchPlaceholder} aria-label={s.searchAria}
            className="h-[48px] w-full border-0 bg-transparent text-[15px] outline-none" />
          {query && <button type="button" onClick={() => setQuery("")} className="text-[11px] text-muted">{s.clear}</button>}
        </label>
        <div className="flex rounded-[15px] border border-line bg-white/85 p-[4px] shadow-[0_6px_20px_rgba(29,32,38,.05)]">
          {(["universe", "list"] as const).map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={`h-[40px] rounded-[11px] px-4 text-[12.5px] font-[750] ${mode === m ? "bg-ink text-white" : "text-muted"}`}>
              {m === "universe" ? s.modeUniverse : s.modeList}
            </button>
          ))}
        </div>
      </div>

      {mode === "list" ? (
        <PeopleList people={all} query={query} onOpen={(p) => focus(p, s.openedInUniverse(p.name))} />
      ) : (
        <div className="mx-auto grid w-full max-w-[var(--stage-max-w)] grid-cols-[380px_1fr] gap-4 max-[960px]:grid-cols-1">
          <aside data-se="c1" className="min-h-[560px] rounded-[26px] border border-line bg-white/80 p-[16px] shadow-[0_18px_52px_rgba(25,29,35,.07)] backdrop-blur-[25px]">
            {results ? (
              <SearchResults results={results} onPick={(p) => focus(p, s.nowCentre(p.name))} />
            ) : (
              <>
                <div className="mb-3 px-1 text-[10px] font-[800] uppercase tracking-[.14em] text-faint">{s.frequentFavourites}</div>
                <div className="relative h-[360px] overflow-hidden rounded-[22px] border border-line bg-[radial-gradient(circle_at_50%_54%,rgba(59,109,240,.08)_0_84px,transparent_85px),radial-gradient(circle_at_50%_54%,transparent_0_145px,rgba(74,121,246,.11)_146px_147px,transparent_148px)]">
                  <div className="absolute left-1/2 top-[54%] z-[3] grid h-[84px] w-[84px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[28px] bg-[linear-gradient(145deg,#111318,#343a47)] text-[13px] font-[800] text-white shadow-[0_18px_38px_rgba(25,31,45,.18)]">{s.you}</div>
                  {orbit.map((p, i) => {
                    // Evenly spaced ring around "You" — no overlaps regardless of count.
                    const a = (i / orbit.length) * Math.PI * 2 - Math.PI / 2;
                    const x = 50 + Math.cos(a) * 38, y = 54 + Math.sin(a) * 38;
                    const on = selected?.personId === p.personId;
                    return (
                      <button key={p.personId} type="button" onClick={() => setSelectedId(p.personId)} title={p.name} style={{ left: `${x}%`, top: `${y}%` }}
                        className={`absolute z-[4] grid h-[64px] w-[64px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[22px] border bg-white text-[12px] font-[800] text-ink-2 shadow-[0_10px_24px_rgba(25,31,45,.09)] transition-all duration-200 ${on ? "scale-[1.08] border-[rgba(18,101,242,.45)] shadow-[0_14px_32px_rgba(40,104,240,.18)]" : "border-line hover:scale-[1.08] hover:border-[rgba(18,101,242,.35)]"}`}>
                        {p.initials}
                        {p.favourite && <span className="absolute -right-[5px] -top-[5px] grid h-[22px] w-[22px] place-items-center rounded-full border border-line bg-white text-[11px] text-[#d09a00]">★</span>}
                        <small className="absolute top-[68px] whitespace-nowrap text-[9px] font-[620] text-muted">{p.name.split(" ")[0]}</small>
                      </button>
                    );
                  })}
                  {orbit.length === 0 && <p className="absolute inset-x-0 bottom-3 mb-0 text-center text-[12px] text-muted">{s.noRelationships}</p>}
                </div>
                {favourites.length > 0 && (
                  <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
                    {favourites.map((p) => (
                      <button key={p.personId} type="button" onClick={() => setSelectedId(p.personId)} className="min-w-[110px] rounded-[16px] border border-line bg-white p-[10px] text-left">
                        <b className="block truncate text-[12.5px]">{p.name.split(" ")[0]}</b>
                        <span className="text-[10.5px] text-muted">{s.messages(p.messageCount ?? "")}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </aside>

          <div data-se="c2"><CardTransition transitionKey={selected?.personId ?? "none"}>
            {selected ? <PersonDetail person={selected} /> : <div className="rounded-[30px] border border-line bg-white/70 p-8 text-[14px] text-muted">{s.pickPrompt}</div>}
          </CardTransition></div>
        </div>
      )}
    </>
  );
}

const STATE_CLS = { waiting: "bg-[#edf4ff] text-[#235bc8]", attention: "bg-amber-soft text-amber", none: "bg-paper-2 text-muted" } as const;
export function stateChip(p: Person, t: Dict = dict("en")) { const k = p.openState ?? "none"; return { label: t.people.state[k], cls: STATE_CLS[k] }; }
export function lastSeen(p: Person, t: Dict = dict("en")) { return p.lastSeenAt ? t.people.daysAgo(Math.max(0, Math.floor((Date.now() - Date.parse(p.lastSeenAt)) / 864e5))) : "—"; }

/** Compact ranked matches (≤8): only decision context, best relationship first. */
function SearchResults({ results, onPick }: { results: Person[]; onPick: (p: Person) => void }) {
  const { t } = useT();
  const s = t.people.search;
  return (
    <>
      <div className="mb-3 flex items-end justify-between px-1">
        <b className="text-[13.5px]">{s.matches(results.length)}</b>
        <span className="text-[10.5px] text-faint">{s.bestFirst}</span>
      </div>
      {results.length === 0 && <p className="mb-0 px-1 py-10 text-center text-[13px] text-muted">{s.noMatches}</p>}
      <div className="grid gap-2">
        {results.map((p) => {
          const st = stateChip(p, t);
          return (
            <button key={p.personId} type="button" onClick={() => onPick(p)} className="grid grid-cols-[44px_1fr_auto] items-center gap-[11px] rounded-[16px] border border-line bg-white p-[12px] text-left transition-all hover:border-[rgba(18,101,242,.35)] hover:shadow-[0_8px_20px_rgba(40,104,240,.08)]">
              <span className="grid h-[44px] w-[44px] place-items-center rounded-[15px] bg-paper-2 text-[12px] font-[800]">{p.initials}</span>
              <span className="min-w-0">
                <strong className="block truncate text-[13px]">{p.name}</strong>
                <span className="block truncate text-[11px] text-muted">{p.company ?? p.email} · {lastSeen(p, t)}</span>
                <span className="block text-[10px] text-ink-2/70">{s.meta(p.strength ?? 0, p.messageCount ?? 0, p.repliedThreads ?? 0)}</span>
              </span>
              <span className={`whitespace-nowrap rounded-full px-2 py-[5px] text-[10px] font-[800] ${st.cls}`}>{st.label}</span>
            </button>
          );
        })}
      </div>
      <p className="mb-0 mt-3 px-1 text-[11px] leading-[1.5] text-faint">{s.hint}</p>
    </>
  );
}
