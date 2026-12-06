"use client";

import { useCallback } from "react";
import type { DataProvider } from "@/lib/data/provider";
import { useProviderQuery } from "@/lib/data/useData";

/**
 * Debug route: renders the raw mock data as served through the DataProvider
 * interface. Note: OTP codes are Class 1 and deliberately absent — signals
 * carry no code value, and this page never calls revealOtpCode.
 */
export function DebugClient() {
  const read = useCallback(async (data: DataProvider) => {
    const [summary, decisions, waiting, reviews, corrections, people, activity, tidyPlan, signals, calendar] =
      await Promise.all([
        data.getTodaySummary(),
        data.getDecisions(),
        data.getWaitingItems(),
        data.getReviewItems(),
        data.getCorrections(),
        data.getPeople(),
        data.getActivity(),
        data.getTidyPlan(),
        data.getSignals(),
        data.getCalendarDay(),
      ]);
    return { summary, decisions, waiting, reviews, corrections, people, activity, tidyPlan, signals, calendar };
  }, []);

  const all = useProviderQuery(read);

  if (!all) return <p className="p-6 text-muted">Loading mock data…</p>;

  return (
    <div className="h-full w-full overflow-auto bg-white p-6 font-mono text-[12px] leading-relaxed">
      <h1 className="mb-2 text-[14px] font-bold">DataProvider debug dump</h1>
      {Object.entries(all).map(([key, value]) => (
        <details key={key} open>
          <summary className="cursor-pointer py-1 font-bold text-blue">
            {key}
          </summary>
          <pre className="overflow-x-auto rounded-lg bg-paper-2 p-3">
            {JSON.stringify(value, null, 2)}
          </pre>
        </details>
      ))}
    </div>
  );
}
