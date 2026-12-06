# Xaviour

Xaviour reads your Gmail for you and tells you the few things that need you. It sorts mail with fixed rules first,
asks a language model only where rules cannot decide, and never sends a message without your confirmation.

> Status: this repository is being prepared for its first public release. Running it on your own machine is
> described in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md), which says exactly what has been verified and what has
> not. Anything marked **planned** or "not supported yet" does not work yet.

## Two ways to use it

**1. Self-hosted (free, Apache-2.0).** You run Xaviour yourself with your own Google Cloud OAuth client, your own
Postgres database and your own model credentials. Your mail, the rules and what Xaviour learns about your preferences
stay in your database. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

**2. Managed cloud (app.xaviour.ai).** The same software, run for you on AWS, with nothing to set up.

## How it decides

- **Rules first.** Most mail (receipts, newsletters, notices) is sorted by ordinary code with closed categories.
- **A model only where needed.** For the rest, a model returns one of a fixed set of codes, never free text that
  is acted on.
- **Your preferences, stored locally.** When you tell Xaviour something is not relevant, it stores a rule: a sender's
  domain plus a closed kind of thing. Rules live in your Postgres database, can be paused or forgotten, are never
  silently deleted, and can only make an item quieter; a high-stakes security alert is never hidden.
- **Spend limits.** A daily limit per user and one for the whole service. When either is reached, or the total cannot
  be read, model calls stop and rules-only sorting carries on.

## Repository layout

| Path | What it is |
|---|---|
| `apps/web` | The web app and API (Next.js App Router, TypeScript, Postgres) |
| `vnext` | The reading and sorting engine and its tests |
| `infra`, `platform` | AWS infrastructure definitions (CDK) |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
