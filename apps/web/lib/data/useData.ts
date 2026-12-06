"use client";

import { useCallback, useEffect, useState } from "react";
import type { DataProvider, LoadStatus } from "./provider";
import { getDataProvider } from "./index";

/** Components access the DataProvider only through this hook. */
export function useData(): DataProvider {
  return getDataProvider();
}

/**
 * Read a value from the provider and re-read it after any mutation.
 * `read` must be stable or wrapped in useCallback by the caller.
 */
export function useProviderQuery<T>(read: (data: DataProvider) => Promise<T>): T | undefined {
  const data = useData();
  const [value, setValue] = useState<T>();

  const refresh = useCallback(() => {
    let cancelled = false;
    // A failed read keeps the previous value (or undefined). The provider owns retries and
    // announces every outcome through `subscribe`, so this re-runs by itself — never a stuck view.
    void read(data).then((v) => {
      if (!cancelled) setValue(v);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [data, read]);

  useEffect(() => {
    const cancel = refresh();
    const unsubscribe = data.subscribe(() => void refresh());
    return () => {
      cancel();
      unsubscribe();
    };
  }, [data, refresh]);

  return value;
}

/**
 * The data lifecycle (loading / cold / syncing / ready / failed / error / reconnect).
 * Re-renders on every provider notification, so a view can explain "no data yet"
 * and show retry state without owning any timers itself.
 */
export function useLoadStatus(): LoadStatus {
  const data = useData();
  const [status, setStatus] = useState<LoadStatus>(() => data.getLoadStatus());
  useEffect(() => {
    setStatus(data.getLoadStatus());
    return data.subscribe(() => setStatus(data.getLoadStatus()));
  }, [data]);
  return status;
}
