<div align="center">

# Xaviour

**Your inbox, read for you. The few things that need you, in plain words.**

Xaviour reads your Gmail, sorts most of it with fixed rules, asks a language model only where rules cannot decide,
and never sends a message without your confirmation.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](apps/web/tsconfig.json)
[![Next.js](https://img.shields.io/badge/Next.js-App_Router-000000?logo=nextdotjs&logoColor=white)](apps/web)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Open Beta](https://img.shields.io/badge/Open_Beta-app.xaviour.ai-6C5CE7)](https://app.xaviour.ai)

[**Try the Open Beta →**](https://app.xaviour.ai) · [Self-host it](#self-hosted-quick-start) · [How it works](#architecture-and-the-learning-loop) · [Contribute](#contributing)

<br>

<img src="docs/assets/brief-desktop.png" alt="The Brief: a short page that says what needs you today" width="900">

</div>

<br>

| A card, opened | Ask over Gmail |
|---|---|
| <img src="docs/assets/brief-card-detail.png" alt="One card: the story so far, a prepared reply and your calendar" width="440"> | <img src="docs/assets/ask-gmail.png" alt="Ask a question; Xaviour searches Gmail, reads the three emails that fit best and cites them" width="440"> |
| The story so far, a reply prepared for you, and your calendar beside it. Nothing leaves until you approve. | Ask in your own words. Xaviour searches, reads at most three emails in full, and shows which ones it used. |

<sub>Every screenshot shows invented data from the demo harness (<code>.example</code> senders, no real mailbox). See <a href="docs/assets/README.md">docs/assets</a>.</sub>

## Two ways to use it

| | Managed cloud | Self-hosted |
|---|---|---|
| **Where** | [app.xaviour.ai](https://app.xaviour.ai) | Your own machine |
| **Status** | **Open Beta (first 50 seats)** | Available now |
| **Setup** | None: sign in with Google | Your Google OAuth client, your Postgres, your model credentials |
| **Models** | Claude on Amazon Bedrock, EU region | Amazon Bedrock, the Anthropic API, or none (rules only) |
| **Cost** | Free during open beta | Free, Apache-2.0 |
| **Your data** | Encrypted, in the EU | Stays in your database |

**[Join the Open Beta at app.xaviour.ai →](https://app.xaviour.ai)** (first 50 seats, free during open beta)

## What it does

- **The Brief.** One short page instead of an inbox: what needs you, what is waiting on other people, what was
  handled, and what Xaviour was not sure about.
- **Prepared replies, sent only by you.** A draft is written for you; *Approve and send* waits five seconds so you
  can undo, and nothing leaves before that.
- **Ask.** Questions about your mail, answered from your cards or, with your permission, from a Gmail search with
  the sources shown.
- **Tidy.** Clears newsletters and promotions in batches you approve, with undo. Bills, banking and conversations
  are protected.
- **Calendar aware.** Google Calendar sits beside each card, so a reply can account for a clash.
- **It learns from one tap.** Say "not relevant" once and Xaviour stores a rule you can see, pause or forget.

## Self-hosted quick start

You need Node 26, pnpm 11, PostgreSQL 17 and a Google Cloud project. A model provider is optional: without one,
mail is sorted by rules only.

```bash
git clone https://github.com/xaviour-ai-2026/xaviour.git && cd xaviour
pnpm install --frozen-lockfile

createdb xaviour_local                                  # the database name is fixed
cp apps/web/.env.example apps/web/.env.local            # then fill in the placeholders (see below)

cd apps/web
node --env-file=.env.local scripts/db-migrate-local.mjs # creates the tables and the limited app role
cd ../..

pnpm --filter @xaviour/web build
cd apps/web && pnpm exec next start -p 3000             # open http://localhost:3000
```

What goes in `apps/web/.env.local`:

1. **Google OAuth client** (type "Web application") with the redirect URI
   `http://localhost:3000/api/auth/google/callback`, and the Gmail and Calendar APIs enabled:
   `XAVIOUR_GOOGLE_OAUTH_CLIENT_ID`, `XAVIOUR_GOOGLE_OAUTH_CLIENT_SECRET`.
2. **A key of your own** that protects stored Google tokens: `XAVIOUR_TOKEN_KEK` (`openssl rand -base64 32`).
3. **A model provider (optional).** Either AWS credentials with access to Claude on Amazon Bedrock in `eu-west-1`
   (the default), or `XAVIOUR_VNEXT_BRIEF_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`.

The full guide, [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md), explains every step and says exactly what has been
verified in a self-hosted run and what has not (it is honest about both). Want to see the page before setting
anything up? Run the demo on invented data:

```bash
node --import ./apps/web/scripts/register-ts.mjs vnext/tools/demo-harness.ts   # http://localhost:8852
```

## Architecture and the learning loop

```mermaid
flowchart LR
  G[Gmail and Calendar] --> R[1. Fixed rules<br>closed categories]
  R -- decided --> B[The Brief]
  R -- cannot decide --> M[2. Model reading<br>names masked, closed codes only]
  M --> B
  B --> Y{You}
  Y -- approve, undo, 'not relevant' --> P[(3. Your Postgres<br>preference rules)]
  P --> R
  C[4. Daily spend limits] -. stop model calls .-> M
```

1. **Deterministic rules first.** Most mail (receipts, newsletters, notices, sign-in codes) is sorted by ordinary
   code into closed categories. No model sees it, it costs nothing, and the same email always gets the same answer.
2. **Closed-code triage where rules cannot decide.** A model reads the email, with the names and addresses Xaviour
   recognises replaced first, and answers with one value from each fixed list: what kind of thing it is, the
   stakes, whether it needs you, by when. Its free text is never acted on, so a cleverly worded email cannot give
   the system instructions.
3. **Preferences learned locally.** When you correct Xaviour, it stores a rule in your Postgres database: a
   sender's domain plus a closed kind of thing. Rules can be paused or forgotten, are never silently deleted, and
   can only make an item quieter. A high-stakes security alert is never hidden.
4. **Daily spend limits.** One limit per user and one for the whole service. When either is reached, or the total
   cannot be read, model calls stop for the day and rules-only sorting carries on.
5. **You confirm every action.** Sending, archiving and labelling happen only after your tap, each with a record
   of what was done.

### Repository layout

| Path | What it is |
|---|---|
| `apps/web` | The web app and API (Next.js App Router, TypeScript, Postgres with row-level security) |
| `vnext` | The reading and sorting engine, the Brief page and their tests |
| `infra`, `platform` | The managed service's AWS definitions (CDK); not a general installer |
| `docs` | Self-hosting guide, contracts and screenshots |

## Roadmap

| | Status |
|---|---|
| Gmail | **Live** |
| Google Calendar | **Live** |
| Outlook | Planned, help wanted |
| Microsoft Teams | Planned, help wanted |
| Slack | Planned, help wanted |
| Lumen browser integration (scoped access tokens, read and act) | **Live**: see [docs/LUMEN_INTEGRATION.md](docs/LUMEN_INTEGRATION.md) |
| Local open-weights models | Not supported yet |

"Planned" means not built yet. If you want one of these sooner, the next section is for you.

## Contributing

Pull requests are welcome. Three areas where help matters most:

- **Connectors (Outlook, Teams, Slack).** A connector reads from a provider and hands events to the engine in
  `vnext`. It decides nothing itself, which keeps it small and testable.
- **Triage improvements.** Better rules, with tests that show what they change and what they must never touch.
- **Interface polish.** The Brief, cards, Ask and the phone layout. Use the demo harness above to work without a
  mailbox.

Start with [CONTRIBUTING.md](CONTRIBUTING.md) (the ground rules are strict because this software reads private
mail), the [Code of Conduct](CODE_OF_CONDUCT.md), and the issue templates. Security problems go through
[SECURITY.md](SECURITY.md), never a public issue.

## Feedback and direct contact

Product feedback, ideas and self-hosting notes are read by the founder. Write to
**[christopher@xaviour.ai](mailto:christopher@xaviour.ai)**: what worked, what confused you, what you wish it did.
For bugs and feature requests, an [issue](../../issues/new/choose) is best so others can follow along. Please never
include real emails or personal data in either.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
