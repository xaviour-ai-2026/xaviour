<div align="center">

# Xaviour

### Your inbox, read for you. The few things that need you, in plain words.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](apps/web/tsconfig.json)
[![Next.js](https://img.shields.io/badge/Next.js-App_Router-000000?logo=nextdotjs&logoColor=white)](apps/web)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Open Beta](https://img.shields.io/badge/Open_Beta-free-6C5CE7)](https://app.xaviour.ai)

<br>

[![Try the managed cloud](https://img.shields.io/badge/Try_the_managed_cloud-Free_Open_Beta-6C5CE7?style=for-the-badge)](https://app.xaviour.ai)
&nbsp;
[![Self-host locally](https://img.shields.io/badge/Self--host_locally-Quick_start-24292F?style=for-the-badge)](#self-hosting-quick-start)

<br>

<img src="docs/assets/brief-desktop.png" alt="The Brief: one short page that says what needs you today" width="920">

<sub>Invented data from the demo harness. No real mailbox appears anywhere in this repository.</sub>

</div>

<br>

Xaviour reads your Gmail and Google Calendar, sorts most mail with fixed rules, asks a language model only where
rules cannot decide, and **never sends anything without your confirmation**.

**[How it works](#how-it-works)** · **[Showcase](#product-showcase)** · **[Self-hosting](#self-hosting-quick-start)** · **[Roadmap](#roadmap)** · **[Contributing](#contributing)**

## Two ways to use it

| | Managed cloud | Self-hosted |
|---|---|---|
| **Where** | [app.xaviour.ai](https://app.xaviour.ai) | Your own machine |
| **Status** | **Open Beta (first 50 seats)** | Available now |
| **Setup** | None: sign in with Google | Your Google OAuth client, Postgres and model credentials |
| **Models** | Claude on Amazon Bedrock, EU region | Amazon Bedrock, the Anthropic API, or none (rules only) |
| **Cost** | Free during open beta | Free, Apache-2.0 |
| **Your data** | Encrypted, in the EU | Stays in your database |

## How it works

| | Step | What happens | Why it matters |
|:-:|---|---|---|
| **1** | **Deterministic rules** | Receipts, newsletters, notices and sign-in codes are sorted by ordinary code into closed categories. | No model sees this mail. It costs nothing, and the same email always gets the same answer. |
| **2** | **Closed-code triage** (Claude on Amazon Bedrock, EU) | Where rules cannot decide, a model reads the email with recognised names and addresses masked, and answers only with values from fixed lists: what it is, the stakes, whether it needs you, by when. | Its free text is never acted on, so a cleverly worded email cannot give the system instructions. |
| **3** | **Local preference memory and spend guardrails** | One tap ("not relevant") stores a rule in your Postgres database that you can see, pause or forget. A daily limit per user and one for the whole service stop model calls when reached. | Rules can only make an item quieter, never hide a high-stakes alert. When a limit is hit, rules-only sorting carries on. |

Every action on your mailbox (send, archive, label) happens only after your tap, with a record of what was done.

## Product showcase

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/brief-card-detail.png" alt="One card opened: the story so far, a prepared reply and the calendar">
      <br><b>A card, opened</b><br>
      The story so far, a reply prepared for you, and your calendar beside it. Nothing leaves until you approve.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/ask-gmail.png" alt="Ask a question; Xaviour searches Gmail and cites the emails it used">
      <br><b>Ask over Gmail</b><br>
      Ask in your own words. Xaviour searches, reads at most three emails in full, and shows which ones it used.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/consent-eu-bedrock.png" alt="The notice shown before the first Brief: what is read, where, and by which model">
      <br><b>Consent first</b><br>
      Before the first Brief, a plain notice says what is read, that it is processed in the EU, and which model reads it.
    </td>
    <td width="50%" valign="top">
      <b>Also in the product</b>
      <ul>
        <li><b>The Brief</b>: what needs you, what waits on others, what was handled.</li>
        <li><b>Prepared replies</b>: <i>Approve and send</i> waits five seconds so you can undo.</li>
        <li><b>Tidy</b>: clears newsletters in batches you approve. Bills and conversations are protected.</li>
        <li><b>Calendar aware</b>: a reply can account for a clash.</li>
        <li><b>Connected apps</b>: scoped access tokens (read / act) that can never send.</li>
      </ul>
    </td>
  </tr>
</table>

<sub>Every screenshot shows invented data (<code>.example</code> senders). See <a href="docs/assets/README.md">docs/assets</a>.</sub>

## Self-hosting quick start

**See it first, with no setup.** The demo harness serves the real Brief page on invented data: no database, no
Google account, no model.

```bash
git clone https://github.com/xaviour-ai-2026/xaviour.git && cd xaviour
pnpm install --frozen-lockfile
node --import ./apps/web/scripts/register-ts.mjs vnext/tools/demo-harness.ts   # http://localhost:8852
```

### Prerequisites

| You need | Version | Notes |
|---|---|---|
| Node.js | 22 or newer | Tested on 22 and 26 |
| pnpm | 11 | Pinned in `package.json` (`packageManager`) |
| PostgreSQL | 16 or newer | Tested on 16 and 17. Holds all state, including your rules and spend records |
| Google Cloud project | n/a | An OAuth client (type "Web application") with the Gmail and Calendar APIs enabled |
| Model provider | optional | Claude on Amazon Bedrock (`eu-west-1`, the default) **or** an Anthropic API key. Without one, mail is sorted by rules only |

### Run it against your own mailbox

1. **Create the database.** The name is fixed.

   ```bash
   createdb xaviour_local
   ```

2. **Create your settings file** and fill in the placeholders (listed below).

   ```bash
   cp apps/web/.env.example apps/web/.env.local
   ```

3. **Create the tables** and the limited app role.

   ```bash
   cd apps/web && node --env-file=.env.local scripts/db-migrate-local.mjs && cd ../..
   ```

4. **Build and start.**

   ```bash
   pnpm --filter @xaviour/web build
   cd apps/web && pnpm exec next start -p 3000   # http://localhost:3000
   ```

What goes in `apps/web/.env.local`:

| Setting | What it is |
|---|---|
| `XAVIOUR_GOOGLE_OAUTH_CLIENT_ID`, `XAVIOUR_GOOGLE_OAUTH_CLIENT_SECRET` | Your Google OAuth client. Redirect URI: `http://localhost:3000/api/auth/google/callback` |
| `XAVIOUR_TOKEN_KEK` | A key of your own that protects stored Google tokens: `openssl rand -base64 32` |
| AWS credentials, **or** `XAVIOUR_VNEXT_BRIEF_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` | Optional model provider |

The full guide, [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md), explains every step and says exactly what has been
verified in a self-hosted run and what has not.

## Roadmap

| Phase | Focus | Status |
|---|---|---|
| **1** | Core email and calendar: Gmail, Calendar, rules, closed-code triage, Brief, Ask, spend caps, scoped API tokens | ✅ Live |
| **2** | Native mobile apps (iOS and Android) | 🚧 Next |
| **3** | Voice-first Brief and reply | 🗓️ Planned |
| **4** | More channels: Outlook / Microsoft 365, Teams, Slack, and the Lumen tabless browser | 🗓️ Planned |
| **5** | Adaptive self-learning engine | 🗓️ Planned |

Details, and what "planned" does and does not promise: **[ROADMAP.md](ROADMAP.md)**.

## Repository layout

| Path | What it is |
|---|---|
| `apps/web` | The web app and API (Next.js App Router, TypeScript, Postgres with row-level security) |
| `vnext` | The reading and sorting engine, the Brief page and their tests |
| `infra`, `platform` | The managed service's AWS definitions (CDK); not a general installer |
| `docs` | Self-hosting guide, the [connected-app API](docs/LUMEN_INTEGRATION.md), contracts and screenshots |

## Contributing

Pull requests are welcome. Good places to start: **connectors** (Outlook, Teams, Slack), **triage rules**,
**interface polish** and **self-hosting with Docker**. The demo harness lets you work without a mailbox.

Read [CONTRIBUTING.md](CONTRIBUTING.md) first (the ground rules are strict because this software reads private
mail), then the [Code of Conduct](CODE_OF_CONDUCT.md). Security problems go through [SECURITY.md](SECURITY.md),
never a public issue.

## Feedback

Product feedback, ideas and self-hosting notes are read by the founder:
**[christopher@xaviour.ai](mailto:christopher@xaviour.ai)**. For bugs and feature requests, an
[issue](../../issues/new/choose) is best so others can follow along. Please never include real emails or personal
data in either.

## Licence

The source code is licensed under Apache-2.0: see [LICENSE](LICENSE). The Xaviour name, brand and hosted service
are trademarks of Xaviour AI Limited: see [NOTICE](NOTICE).
