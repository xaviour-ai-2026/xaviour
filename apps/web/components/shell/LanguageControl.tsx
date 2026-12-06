"use client";
/**
 * Settings → Language: Automatic · English · Español.
 *
 * Automatic follows this device first and the mailbox second (server/i18n/resolve.ts);
 * English / Español is an explicit choice that wins everywhere (UI, Ask, summaries).
 * Saving reloads the page so the server re-resolves the language for the layout
 * and rebuilds the snapshot's copy — nothing is translated in the browser.
 * When the mailbox strongly disagrees with the device, a one-line hint offers it;
 * Xaviour never switches on its own.
 */
import { useState } from "react";
import { useLocaleInfo, useT } from "@/lib/i18n/client";
import { LANGUAGE_NAMES, type LanguageChoice } from "@/lib/i18n";

const CHOICES: LanguageChoice[] = ["auto", "en", "es"];

export function LanguageControl() {
  const info = useLocaleInfo();
  const { t } = useT();
  const [saving, setSaving] = useState<LanguageChoice | null>(null);
  const [failed, setFailed] = useState(false);

  async function choose(choice: LanguageChoice) {
    if (saving || choice === info.choice) return;
    setSaving(choice);
    setFailed(false);
    try {
      const res = await fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "setLanguage", args: [choice] }) });
      if (!res.ok) throw new Error(String(res.status));
      window.location.reload();
    } catch {
      setFailed(true);
      setSaving(null);
    }
  }

  const label = (c: LanguageChoice) => (c === "auto" ? t.common.settings.languageAuto : LANGUAGE_NAMES[c]);
  return (
    <div className="mt-[10px] border-t border-line pt-[8px]">
      <div className="mb-[6px] text-[11.5px] font-[600] text-ink-2">{t.common.settings.language}</div>
      <div role="radiogroup" aria-label={t.common.settings.language} className="flex gap-1">
        {CHOICES.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={info.choice === c}
            disabled={saving !== null}
            onClick={() => void choose(c)}
            className={`h-7 flex-1 rounded-[9px] border px-2 text-[12px] font-[600] transition-colors disabled:opacity-60 ${info.choice === c ? "border-ink bg-ink text-white" : "border-line bg-white text-ink-2 hover:text-ink"}`}
          >
            {label(c)}
          </button>
        ))}
      </div>
      {info.choice === "auto" && (
        <p className="m-0 mt-[6px] text-[11.5px] text-faint">
          {(info.source === "mailbox" ? t.common.settings.languageAutoMailbox : info.source === "default" ? t.common.settings.languageAutoDefault : t.common.settings.languageAutoHint)(LANGUAGE_NAMES[info.language])}
        </p>
      )}
      {info.choice === "auto" && info.mailboxSuggests && (
        <p className="m-0 mt-[4px] text-[11.5px] text-muted">{t.common.settings.languageMailboxHint(t.common.languageName[info.mailboxSuggests])}</p>
      )}
      {failed && <p className="m-0 mt-[6px] text-[11.5px] text-red">{t.common.settings.languageFailed}</p>}
    </div>
  );
}
