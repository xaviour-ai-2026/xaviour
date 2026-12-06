/**
 * Tidy settings — "Keep my inbox tidy" (continuous Tidy, product pass 2026-09-06).
 * ONE per-account flag with the moment it was switched on. Persisted through the
 * injected DomainStore (StateStore.settings → sync_state.meta on Postgres, a
 * JSON file on the legacy adapter); the flag itself is the user's standing
 * decision that newly indexed mail the engine rates HIGH safe noise may be
 * filed quietly — every quiet action still goes through the action engine
 * (proposal → confirmation record → execution → audit) and stays undoable.
 */
import type { DomainStore } from "../state/stateStore";

export interface TidySettings {
  continuousTidy: boolean;
  /** When the user switched it on — recorded with every continuous job's note. */
  continuousTidyAt?: string;
}

export const DEFAULT_TIDY_SETTINGS: TidySettings = { continuousTidy: false };

export class TidySettingsStore {
  private q: Promise<void> = Promise.resolve();
  private store: DomainStore<TidySettings>;
  private value: TidySettings;
  constructor(store: DomainStore<TidySettings>, loaded: TidySettings | null) {
    this.store = store;
    this.value = { ...DEFAULT_TIDY_SETTINGS, ...(loaded ?? {}) };
  }
  get(): TidySettings { return { ...this.value }; }
  setContinuous(on: boolean): TidySettings {
    this.value = on ? { continuousTidy: true, continuousTidyAt: this.value.continuousTidyAt ?? new Date().toISOString() } : { continuousTidy: false };
    const snapshot = { ...this.value };
    this.q = this.q.then(() => this.store.save(snapshot)).catch((err) => console.error("tidy-settings save failed:", err));
    return this.get();
  }
  flush(): Promise<void> { return this.q; }
}
