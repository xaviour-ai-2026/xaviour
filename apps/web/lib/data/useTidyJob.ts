"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TidyJob } from "@xaviour/core/schemas";
import { useData } from "./useData";

/** A job the pump is still working on. */
export const isActiveJob = (j: TidyJob | null | undefined): boolean => !!j && (j.status === "running" || j.status === "undoing");

/**
 * Shared Tidy job status for the progress card and the global chip. Polls the
 * lightweight status call every ~5 s ONLY while a job is active; otherwise a
 * single read on mount and after mutations. `onFinished` fires exactly once
 * when a running/undoing job reaches a terminal state (completion toast).
 */
export function useTidyJob(onFinished?: (job: TidyJob) => void): { job: TidyJob | null | undefined; refresh: () => void } {
  const data = useData();
  const [job, setJob] = useState<TidyJob | null>();
  const wasActive = useRef(false);
  const cb = useRef(onFinished);
  cb.current = onFinished;

  const refresh = useCallback(() => {
    void data.getTidyJob().then((j) => {
      setJob(j);
      if (wasActive.current && !isActiveJob(j) && j) cb.current?.(j);
      wasActive.current = isActiveJob(j);
    }).catch(() => undefined);
  }, [data]);

  useEffect(() => {
    refresh();
    return data.subscribe(refresh);
  }, [data, refresh]);

  useEffect(() => {
    if (!isActiveJob(job)) return;
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [job, refresh]);

  return { job, refresh };
}
