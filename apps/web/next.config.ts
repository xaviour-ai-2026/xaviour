import type { NextConfig } from "next";

// Hardening headers (CASA/ASVS V14.4). No CSP here on purpose: there is no
// existing nonce architecture and a blind policy could break Google OAuth or
// Next's inline runtime — CSP is tracked separately. Microphone stays allowed
// for the voice features; frame-ancestors is expressed via X-Frame-Options
// because that is the only clickjacking control that needs no CSP.
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), geolocation=(), payment=(), usb=()" },
];

const nextConfig: NextConfig = {
  transpilePackages: ["@xaviour/core"],
  poweredByHeader: false, // no framework fingerprint
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // The canonical app: a request to / that carries a Xaviour session cookie is served by the vNext canvas route
  // (server/vnext/http.ts, root mode), which decides canvas / enrol page / classic / cleared-cookie landing. Without a
  // cookie, / is the public landing (app/page.tsx). The URL stays / in every case.
  async rewrites() {
    return { beforeFiles: ["xav_session", "xav_dev_session"].map((key) => ({ source: "/", has: [{ type: "cookie" as const, key }], destination: "/canvas" })), afterFiles: [], fallback: [] };
  },
  // Production container: self-contained server.js + pruned node_modules only —
  // no dev dependencies, no pnpm, no source tree in the image.
  output: "standalone",
  // NOTE: the AWS SDK v3 clients are NOT output-traced (pnpm's symlinked store
  // does not survive tracing) — the production image copies a flat, exactly
  // pinned npm install from apps/web/docker/sdk-runtime instead (Dockerfile).
  // Root-cause fix (2026-08-14): the Playwright e2e dev server (mock data)
  // must NOT share a build dir with the normal dev server (live data) — a
  // shared .next let the e2e run overwrite live chunks with mock-inlined ones.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Build provenance for in-app feedback (server-side only reads it): the release build sets
  // XAVIOUR_BUILD_SHA=<git sha>; inlined at build time, so no task-definition change is needed.
  env: { XAVIOUR_BUILD_SHA: process.env.XAVIOUR_BUILD_SHA ?? "" },
  // instrumentation.ts is compiled for the edge runtime as well, although its body returns at once there. Webpack still
  // follows its dynamic imports (pump, autoHandle, vnextSync, vnext/data) into the Bedrock SDK, pg and node:child_process, none of which exist
  // on the edge: that is what broke `next dev` (and the Playwright suite) on this line. Those imports are never
  // executed on the edge, so they are ignored there only; the Node server and the production standalone bundle are untouched.
  webpack: (config, { nextRuntime, webpack }) => {
    if (nextRuntime === "edge") {
      config.plugins.push(new webpack.IgnorePlugin({ resourceRegExp: /^\.\/server\/jobs\/(pump|autoHandle|vnextSync)$/ }));
      // Release 103: the boot warm-up of the pilot's Brief system (server/vnext/data.ts reads Postgres): Node only, too.
      config.plugins.push(new webpack.IgnorePlugin({ resourceRegExp: /^\.\/server\/vnext\/data$/ }));
    }
    return config;
  },
};

export default nextConfig;
