import type { DataProvider } from "./provider";
import { MockDataProvider } from "./mock/MockDataProvider";
import { LiveDataProvider } from "./live/LiveDataProvider";

export type { DataProvider } from "./provider";

/**
 * The only place the app knows which DataProvider implementation it runs on.
 * LIVE IS THE DEFAULT. Mock is explicit opt-in (NEXT_PUBLIC_DATA_SOURCE=mock,
 * used by the Playwright smokes and demos) — so a stale bundle or missing env
 * flag can never silently show fake data as if it were real.
 */
let instance: DataProvider | null = null;

export function getDataProvider(): DataProvider {
  if (!instance) {
    const useMock = process.env.NEXT_PUBLIC_DATA_SOURCE === "mock";
    instance = useMock ? new MockDataProvider() : new LiveDataProvider();
    if (typeof window !== "undefined") {
      // Deliberate, always-on breadcrumb: one line that settles "which data
      // am I looking at?" in any browser, any time.
      console.info(`[xaviour] data provider: ${useMock ? "MOCK (explicit opt-in)" : "LIVE"}`);
    }
  }
  // Dev-only: lets /debug/data sessions exercise mutations from the console.
  if (process.env.NODE_ENV === "development" && typeof window !== "undefined") {
    (window as Window & { __xaviourData?: DataProvider }).__xaviourData = instance;
  }
  return instance;
}
