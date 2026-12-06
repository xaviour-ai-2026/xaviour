import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000, // the first test also pays the dev server's cold compile of /classic (~40 s on this machine)
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3100",
    viewport: { width: 1280, height: 800 },
    contextOptions: { reducedMotion: "reduce" },
    video: process.env.PW_VIDEO ? "on" : "off",
  },
  webServer: {
    // Smokes assert the mock seeds. NEXT_DIST_DIR isolates this server's build
    // output — sharing .next with the live dev server poisons its bundle.
    command: "PORT=3100 NEXT_PUBLIC_DATA_SOURCE=mock NEXT_DIST_DIR=.next-e2e pnpm dev",
    port: 3100,
    reuseExistingServer: true,
    timeout: 90_000,
  },
});
