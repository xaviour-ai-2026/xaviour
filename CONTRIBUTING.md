# Contributing to Xaviour

Thank you for being here. Xaviour is open source so that people can see exactly how their mail is handled, run it
themselves, and make it better. This guide gets you from clone to pull request.

Xaviour reads private mail, so a few rules are stricter than in most projects. They are short, and they are
[listed below](#guardrails).

## Good first contributions

| Area | What helps | Where to look |
|---|---|---|
| **Connectors** | Outlook / Microsoft 365, Microsoft Teams, Slack. A connector reads from a provider and hands events to the engine; it decides nothing itself. Open a feature request first so the event shape is agreed. | `vnext/src/connectors` |
| **Triage rules** | Better deterministic rules, each with tests showing what it changes and what it must never touch. | `vnext/src`, `vnext/tests` |
| **UI polish** | The Brief, cards, Ask, Settings and the phone layout. | `vnext/web/dock` |
| **Self-hosting with Docker / Compose** | There is no container setup for self-hosters yet. A small, documented one would help many people. | `docs/SELF_HOSTING.md` |

Not sure where to start? Write to **christopher@xaviour.ai** or open an issue.

## Set up

You need Node 22 or newer, pnpm 11 and PostgreSQL 16 or newer (tested on Node 22 and 26, PostgreSQL 16 and 17).

```bash
git clone https://github.com/xaviour-ai-2026/xaviour.git && cd xaviour
pnpm install --frozen-lockfile
```

**Work without a mailbox.** The demo harness serves the real Brief page on invented data: no database, no Google
account, no model.

```bash
node --import ./apps/web/scripts/register-ts.mjs vnext/tools/demo-harness.ts   # http://localhost:8852
```

To run the full app against your own mailbox, follow [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

## Run the checks

Run these before you open a pull request. Some web tests use a real local database: create and migrate
`xaviour_local` first (steps 1 to 3 of the [quick start](README.md#run-it-against-your-own-mailbox)). Five engine
tests are skipped unless you also run `node vnext/tools/db-migrate-vnext-local.mjs`.

| Where | Command | What it checks |
|---|---|---|
| `apps/web` | `pnpm typecheck` | Types |
| `apps/web` | `pnpm test` | The web app and API |
| `vnext` | `npm test` | The reading and sorting engine |

## Guardrails

These are not negotiable, and a pull request that breaks one is closed rather than fixed.

1. **`.example` data only.** No real mail, names or addresses in code, tests, fixtures, issues or screenshots.
   Use `example.com` senders and invented people. Screenshots come from the demo harness.
2. **A human confirms every send.** Any change that acts on a mailbox (send, archive, label, trash) needs a test
   proving the owner agreed first.
3. **Model answers are closed codes.** A model may choose from a fixed list; its free text is never acted on.
4. **No secrets in source or committed config.** Credentials come from the configured secret provider.
5. **Pin exact dependency versions.** No floating tags, and nothing published less than a day ago.

## How a contribution goes

1. **Open or pick an issue** (bug report or feature request template) so work is not done twice.
2. **Fork and branch.** Keep the change to one thing.
3. **Run the checks** and fill in the pull request template: what you changed, and what you deliberately left alone.
4. **Review.** Changes that touch sending, permissions or what a model may see get a slower, closer review.

## Feedback and direct contact

Not everything needs a pull request. Product feedback, ideas and notes from running Xaviour yourself go straight to
the founder: **christopher@xaviour.ai**. Please never include real emails or personal data.

- Security problems: [SECURITY.md](SECURITY.md), never a public issue.
- Behaviour: the [Code of Conduct](CODE_OF_CONDUCT.md).

By contributing you agree that your contribution is licensed under Apache-2.0. The Xaviour name and brand are not
part of that licence: see [NOTICE](NOTICE).
