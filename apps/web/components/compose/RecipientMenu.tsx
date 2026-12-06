"use client";

/**
 * The @-mention recipient picker.
 *
 * Recipients come from the people Xaviour already knows — the same index the
 * People space uses — ranked by relationship strength, so the person you
 * actually mean is first. A typed address is always accepted too: the server
 * validates every recipient regardless of where it came from.
 *
 * Two pieces: `useMentionQuery` owns the "@…" token in the textarea, and
 * `RecipientMenu` renders the suggestions. Kept apart from the canvas so the
 * same picker can serve reply, People and any future surface.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { Person } from "@xaviour/core/schemas";
import type { DataProvider } from "@/lib/data/provider";
import { useProviderQuery } from "@/lib/data/useData";
import { useT } from "@/lib/i18n/client";

export interface Recipient {
  name: string;
  email: string;
  initials: string;
}

/** Trailing "@token" at the caret — the only place a mention can be typed. */
const MENTION_RE = /(^|\s)@([\w.\-+@]*)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const initialsOf = (name: string) =>
  name.split(/\s+/).map((w) => w[0] ?? "").slice(0, 2).join("").toUpperCase() || "@";

export function toRecipient(p: Person): Recipient | null {
  if (!p.email) return null; // a person with no address cannot be a recipient
  return { name: p.name, email: p.email, initials: p.initials || initialsOf(p.name) };
}

/** Tracks the "@…" token under the caret and owns the picker's keyboard. */
export function useMentionQuery(text: string, ref: RefObject<HTMLTextAreaElement | null>) {
  const [index, setIndex] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);

  // Re-read the caret on every change so the token is read at the cursor,
  // not at the end of the text.
  useEffect(() => {
    setCaret(ref.current?.selectionStart ?? null);
  }, [text, ref]);

  const query = useMemo(() => {
    const upto = text.slice(0, caret ?? text.length);
    return MENTION_RE.exec(upto)?.[2] ?? null;
  }, [text, caret]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  /** Swap the live "@token" for the chosen person's first name. */
  const replaceWith = useCallback(
    (current: string, name: string) => {
      const at = caret ?? current.length;
      const head = current.slice(0, at).replace(MENTION_RE, (_m, sp: string) => `${sp}@${name}`);
      return head + current.slice(at);
    },
    [caret],
  );

  const onKeyDown = useCallback(
    (pick: (r: Recipient) => void) => (e: KeyboardEvent<HTMLTextAreaElement>) => {
      // The picker only claims keys while it is actually offering something.
      const menu = document.querySelector<HTMLElement>("[data-mention-menu]");
      const count = Number(menu?.dataset.count ?? 0);
      if (query === null || count === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setIndex((i) => (i + 1) % count);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((i) => (i - 1 + count) % count);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = menu?.querySelector<HTMLElement>(`[data-i="${index}"]`);
        const email = chosen?.dataset.email;
        const name = chosen?.dataset.name;
        if (email && name) pick({ email, name, initials: chosen?.dataset.initials || initialsOf(name) });
      }
    },
    [query, index],
  );

  return { query, active: query !== null, index, setIndex, replaceWith, onKeyDown };
}

export function RecipientMenu({
  query,
  chosen,
  data,
  onPick,
  index,
  onIndex,
}: {
  query: string | null;
  chosen: Recipient[];
  data: DataProvider;
  onPick: (r: Recipient) => void;
  index: number;
  onIndex: (i: number) => void;
}) {
  const everyone = useProviderQuery(useCallback((d: DataProvider) => d.getPeople(), []));
  const { t } = useT();
  const [searched, setSearched] = useState<Person[] | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The cached snapshot answers instantly; a longer token also asks the server,
  // which searches the whole index rather than the top-40 shelf.
  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    if (!query || query.trim().length < 2) {
      setSearched(null);
      return;
    }
    debounce.current = setTimeout(() => {
      void data.searchPeople(query).then(setSearched).catch(() => setSearched(null));
    }, 200);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [query, data]);

  const items = useMemo<Recipient[]>(() => {
    if (query === null) return [];
    const pool = [...(searched ?? []), ...(everyone ?? [])];
    const q = query.toLowerCase();
    const seen = new Set(chosen.map((c) => c.email.toLowerCase()));
    const out: Recipient[] = [];
    for (const p of pool) {
      const r = toRecipient(p);
      if (!r || seen.has(r.email.toLowerCase())) continue;
      if (q && !r.name.toLowerCase().includes(q) && !r.email.toLowerCase().includes(q)) continue;
      seen.add(r.email.toLowerCase());
      out.push(r);
      if (out.length === 6) break;
    }
    // A typed address is always offered — Xaviour does not have to know someone
    // for the user to be allowed to write to them.
    if (EMAIL_RE.test(query) && !seen.has(query.toLowerCase())) {
      out.push({ name: query, email: query, initials: "@" });
    }
    return out;
  }, [query, searched, everyone, chosen]);

  if (query === null || items.length === 0) return null;

  return (
    <div
      data-mention-menu
      data-count={items.length}
      role="listbox"
      aria-label={t.compose.recipients.ariaLabel}
      className="absolute left-[26px] top-[86px] z-[8] min-w-[280px] rounded-[14px] border border-line-2 bg-white p-1.5 shadow-float"
    >
      {items.map((r, i) => (
        <div
          key={r.email}
          role="option"
          aria-selected={i === index}
          data-i={i}
          data-email={r.email}
          data-name={r.name}
          data-initials={r.initials}
          onMouseEnter={() => onIndex(i)}
          onMouseDown={(e) => {
            e.preventDefault(); // keep the caret in the canvas
            onPick(r);
          }}
          className={`flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-[13px] ${
            i === index ? "bg-blue-soft" : ""
          }`}
        >
          <span className="grid h-[26px] w-[26px] flex-none place-items-center rounded-full bg-[linear-gradient(150deg,#3B3B4E,#6D6A8C)] text-[10px] font-[600] text-white">
            {r.initials}
          </span>
          <span className="min-w-0">
            <b className="block truncate text-[13px] font-[600]">{r.name}</b>
            <span className="block truncate text-[11px] text-muted">{r.email}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
