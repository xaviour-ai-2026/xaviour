# Self-hosting Xaviour

> Status, 6 December 2026. The steps below were run on a clean copy of this repository with placeholder Google
> credentials: database, migrations, build, start, health check, sign-in page and the redirect to Google all worked.
> A real Google sign-in and a real mailbox read were **not** verified in that run; see "What was not verified".

## What you bring

| You bring | Used for | State |
|---|---|---|
| A Postgres database | All of Xaviour's state, including your rules, preference memory and spend records | works |
| A Google Cloud project with an OAuth client | Sign-in and Gmail access for your own account | start of sign-in verified; the full round trip is not |
| Model credentials (optional) | The readings that rules cannot decide | Amazon Bedrock and the Anthropic API are supported in code; local open-weights models are **not supported yet** |
| A place for secrets | OAuth client secret, token key, model key | an environment file (`XAVIOUR_SECRETS=env`) works; AWS Secrets Manager works |

## What stays with you

- **Preference memory** is a table of rules you agreed to: a sender's domain plus a closed kind of thing (for example
  "statements from this bank"). Xaviour proposes a rule when you mark something as not relevant; nothing is stored
  until you accept. You can pause a rule or have it forgotten at any time. Forgetting marks the rule as revoked
  rather than erasing the row, so you can always see what was hidden and why.
- Rules are applied by ordinary code after a reading. They can only make an item quieter, and a high-stakes
  security alert is never moved.
- Text sent to a model has names and addresses replaced by placeholders first, as far as they can be recognised.
  Recognition is not perfect; names inside a message body can get through.

## Setup on your own machine

Verified with Node 22 and 26, pnpm 11.1.3, and PostgreSQL 16 and 17, on macOS. Run everything from the repository root unless a
step says otherwise.

**1. Install.**

```
pnpm install --frozen-lockfile
```

**2. Database.** Create an empty database named `xaviour_local` (the name is fixed: one migration grants access to
it by that name). The migrations create the limited role `xaviour_app` that the app connects as, so run them as a
role that may create roles and tables. The app role has no password: your local Postgres must let it connect from
localhost without one ("trust" authentication for local connections).

```
createdb xaviour_local
```

**3. Google OAuth client.** In your own Google Cloud project: enable the Gmail API and the Google Calendar API,
configure the OAuth consent screen, and create an OAuth client of type "Web application" with this authorised
redirect URI, exactly:

```
http://localhost:3000/api/auth/google/callback
```

Xaviour asks for these scopes, and no others: `openid`, `email`, `https://www.googleapis.com/auth/gmail.modify`,
`https://www.googleapis.com/auth/calendar.events`. Sign-in asks for `openid email` only; the two data scopes are
asked for in a second step when you connect your mailbox. Google restricts the Gmail scope; how to add yourself as
a test user of your own unverified app is described in Google's documentation and was not exercised here.

**4. Environment file.** Copy the example and fill in the placeholders. It explains every variable.

```
cp apps/web/.env.example apps/web/.env.local
openssl rand -base64 32     # paste the output as XAVIOUR_TOKEN_KEK
```

Required: `XAVIOUR_SECRETS=env`, `XAVIOUR_GOOGLE_OAUTH_CLIENT_ID`, `XAVIOUR_GOOGLE_OAUTH_CLIENT_SECRET`,
`XAVIOUR_TOKEN_KEK`, and the two database addresses if yours differ from the defaults.

**5. Migrations.**

```
cd apps/web
node --env-file=.env.local scripts/db-migrate-local.mjs
```

It prints one line per migration and ends with `done`. It can be run again safely.

**6. Build and start.** Use the build; the development server (`next dev`) is not the supported way to run this
line of the code. Port 3000 is fixed by the redirect URI.

```
pnpm --filter @xaviour/web build
cd apps/web && pnpm exec next start -p 3000
```

`next start` prints a warning about the "standalone" output setting; it starts anyway.

**7. Check.**

- `http://localhost:3000/api/health` answers `{"ok":true,...}`.
- `http://localhost:3000/api/ready` answers `{"ready":true}` once the database is reachable.
- `http://localhost:3000/` shows the page with "Continue with Google". That button sends you to Google with your
  client id and the redirect URI above.

Session cookies are marked "Secure". Chrome and Firefox accept them on `http://localhost`; other browsers may not.

### What was not verified

- **A real Google sign-in and consent**, and therefore everything behind it: connecting a mailbox, the first read
  of mail, the pages you see when signed in, sending.
- **Model calls** of any provider in a self-hosted setup.
- The switches in section 8 of `.env.example` (the newer engine and its `/dock` pages, the Brief, background sync):
  they are described from the code, not from a self-hosted run.

### Model providers

- **None.** The default. Mail is sorted by rules only.
- **The Brief reading and Ask** are read by one of two providers, chosen with `XAVIOUR_VNEXT_BRIEF_PROVIDER`:
  - `bedrock`, the default when the variable is unset: Claude Sonnet 5.5 on Amazon Bedrock through the EU inference
    profile `eu.anthropic.claude-sonnet-5-5`. The region is fixed to `eu-west-1` in code. It uses the AWS credentials
    of the process (for example `AWS_PROFILE`); there is no key to configure. The IAM identity needs
    `bedrock:InvokeModel` on that inference profile and on the Claude Sonnet 5.5 foundation model in the EU regions
    the profile routes to, and access to the model must be enabled in your AWS account.
  - `anthropic`: the direct Anthropic API with `ANTHROPIC_API_KEY`.
  - **If you have no AWS account, set `XAVIOUR_VNEXT_BRIEF_PROVIDER=anthropic`.** Otherwise the default looks for
    AWS credentials, finds none, and the Brief and Ask do not read.
  - Not verified here: no model was called on either provider in the self-hosted run. The Bedrock path is the one
    the managed service uses.
- **The sorting adjudicator on Amazon Bedrock.** `XAVIOUR_AI=bedrock` and `XAVIOUR_AI_MODEL`, with AWS credentials
  supplied the usual AWS way. The region is fixed to `eu-west-1` in code today.
- **Local open-weights models.** Not supported yet.

### Not supported yet

- **Running on your own domain.** Outside localhost the app assumes the managed service's address for the Google
  redirect, and the environment-file secret store refuses a deployed environment unless
  `XAVIOUR_ENV_SECRETS_ALLOW_DEPLOYED=yes` is set. The AWS definitions in `infra/` and `platform/` describe the
  managed service's own account layout; they read every account-specific id from the environment
  (`platform/deploy-env.example.sh`) but are not a general installer.

## Spend limits

`XAVIOUR_VNEXT_MODEL_DAILY_USD` (per user, default 1) and `XAVIOUR_VNEXT_MODEL_GLOBAL_DAILY_USD` (whole service)
stop model calls for the day when reached. If the total cannot be read, model calls stop until it can.
