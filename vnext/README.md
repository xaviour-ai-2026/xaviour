# vnext/ — Xaviour Agent Architecture v1, synthetic slice

Isolated workstream. One exception: the gated, local-only web binding in `apps/web` (`/vnext`, `/api/vnext/*`;
off unless `XAVIOUR_VNEXT_ENABLED=true` and the session's tenant:user is on `XAVIOUR_VNEXT_ALLOWED_USERS`; in a deployed
environment only as a single-user beta) imports `src/api/`, `src/state/` and the projection; Next bundles that code
into those three route handlers only (server side). Nothing else in this directory is imported by, built into, or deployed with the
production application. It has no dependencies, no database, no network access and no AWS use.

- `docs/` — Architecture v1 (two parts). Read Part 1 first.
- `src/` — the synthetic vertical slice: event log, correlator, Situation store, capabilities,
  Guardian, fake Executor, Decision API, leases and client projections. All in memory.
- `tests/` — a synthetic customer scenario and the test suite: the 29 specified in Architecture v1,
  Part 2, plus those added during the work (30 on pseudonyms; 31-45 after independent adversarial
  review; 46-50 for Phase 2.5 hardening; 51-65 after the third independent review; 66-69 the ask-omission
  guard; 70-78 after the fourth to tenth independent reviews). `gmailAdapter.test.ts` holds the Phase 3A-0
  connector validations against recorded responses.

## Run

Needs Node 23.6 or newer (TypeScript files run directly; nothing to install).

```bash
cd vnext && npm test
```

```bash
cd vnext && npm run walkthrough
```

Enterprise web canvas on the client projection v1 (local only, loopback, in memory; see
`docs/CANONICAL-CLIENT-PROJECTION.md`):

```bash
cd vnext && npm run web                              # synthetic demo, http://127.0.0.1:4177
cd vnext && npm run web -- --corpus --port 4178      # frozen 3A-C corpus (personal data, vnext/.local)
```

The same canvas inside the real app, on the signed-in user's stored vNext data (local database, read only; see
`apps/web/server/vnext/`). `next dev` with webpack fails on this line (Bedrock SDK), Turbopack works:

```bash
cd apps/web && XAVIOUR_VNEXT_ENABLED=true XAVIOUR_VNEXT_ALLOWED_USERS=dev-tenant-1:dev-user-b pnpm exec next dev --turbopack --port 3210
```

Then open `http://localhost:3210/api/auth/dev-session?user=b` (dev sign-in), then `http://localhost:3210/vnext`.

Type check (optional; uses a TypeScript compiler and Node types you already have installed elsewhere):

```bash
tsc -p vnext/tsconfig.json --typeRoots <path-to>/node_modules/@types
```

## What is real and what is fake

| Real (the thing being proven) | Fake (stands in for something not built) |
|---|---|
| Event dedupe, correlation tiers, reversible merge and split | Provider: `fakeProvider.ts` holds invented mail, chat, calendar and files |
| Situation content derived from evidence links | Model: `stubModel.ts` is a keyword table, not inference |
| Guardian checks, including fail-closed freshness | Executor: `fakeExecutor.ts` mirrors the production engine's surface without importing it |
| Ask-omission guard: deterministic pre-analysis keeps a Situation out of CLEAR when the model is silent on a message with protected indicators | |
| Server-derived human origin in the Decision API | Storage: everything is in memory |
| Canvas status computed from leases and pending work | Connectors, background ingest, real identities |

## Rules for this directory

- No import from `apps/web` or `packages/` that has side effects. Today there are no imports from them at all.
- No migration, route, deployment hook or workspace entry (the gated `apps/web` binding above is the one route). `vnext/` is not in `pnpm-workspace.yaml`
  and the production Docker image is built from an allow-list that does not include it.
- All data is synthetic. No real person, customer, address or message appears here.
