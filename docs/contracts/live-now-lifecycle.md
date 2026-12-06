# Live Now lifecycle — 2026-09-08

Backend implementation; native adoption and genuine OTP/device validation remain separate.

## iOS contract

GET /api/data remains an authenticated full replacement snapshot. Reconcile `signals`
by `signalId`, not kind. An empty array means hide and collapse the entire Live Now area.
All emitted live signals now include `liveUntil` (ISO timestamp): the backend's
verification lease. Clients must hide at the earlier of `liveUntil` and non-null
`expiry.at`, including offline/background return. The shared field is optional for
source builders and fixture compatibility; runtime /api/data stamps it on every signal.
A live client must fail closed when the verification lease is missing or invalid.
`expiry` retains its meaning: stated source deadline, declared OTP policy, or none.
Do not show the verification lease as an OTP countdown or claim it is source expiry.

POST /api/data with existing opaque mobile bearer or browser session:

```json
{"method":"resolveSignal","args":["s-provider-message-id"]}
```

200: `{"signalId":"s-provider-message-id","resolved":true}`. Repeated requests return
200 without changing the first resolution timestamp. Unknown/account-foreign IDs
return 404; invalid IDs 400; existing unauthenticated and CSRF guards remain unchanged.
No tenant/account identifier is accepted in the request. Account comes from the
existing Google-account context. Resolution needs no Gmail sync or Gmail mutation.
The native Understood action must call this operation; local dismissal alone is not
backend resolution. On failure, do not claim resolution succeeded.

`revealSignalValue` and legacy `revealOtpCode` retain `{code}`/404. They check current
durable resolution, expiry, verification, and snapshot membership, then read the
server-only transient vault. Snapshot and reveal responses are no-store. Ask Peek's
explicit code reveal uses the same gate and cannot unmask related historical codes.

## Storage and relevance

No migration. `sync_state.meta.signalLifecycle` uses existing tenant/account-scoped
Postgres with forced RLS. Each stable ID stores only `expiresAt`, `verifiedUntil`, and
`resolvedAt`; no mail content or code is persisted. Read/modify/write transactions lock
the account row, merge only this metadata key, and retain resolution through rebuilds
and restarts. Production auth and Google token storage are unchanged. This lifecycle
uses Postgres even when legacy development JSON domains are enabled; database failure
must not produce unverified live signals.

Successful source reads renew a five-minute verification lease measured from sync
start (not response time). Every response reads durable state again. Omitted IDs lose
verification; failed refresh invalidates verification and clears transient code values.
Other last-good non-signal data can remain visible with its existing sync-error status.
An unread security message alone is insufficient. Non-code security requires fresh
INBOX + UNREAD labels and an explicit risk/action subject (suspicious activity,
unauthorized access, compromised account, action required, secure your account), with
resolved/no-action subjects excluded. Informational sign-in/password-change notices
are not Live Now. Reading/archiving removes eligibility on the next successful source
read; explicit resolution removes it immediately. This conservative English detector
may omit actionable notices phrased differently; it does not prove external account
remediation. There is no generic 48-hour security lifetime. Code-bearing security uses
its existing declared 15-minute code policy, independently of risk-notice rules.

## Validation

Run `pnpm test:lifecycle`, `pnpm test:reveal`, `pnpm test:signals`, `pnpm test:events`,
`pnpm test:dataroute`, `pnpm test:ask`, and `pnpm typecheck` in apps/web.
Lifecycle tests include actual local Postgres with the app role, forced RLS, restart,
concurrent resolution/sync, and tenant isolation. Fixtures test logic only; they are
not evidence of a genuine Gmail OTP arriving or a physical-device expiry test.
