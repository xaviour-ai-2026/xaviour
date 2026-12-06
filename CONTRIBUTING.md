# Contributing

Thank you for looking. Xaviour reads private mail, so the rules below are stricter than in most projects.

## Ground rules

1. **No real mail, names or addresses in code, tests, fixtures or screenshots.** Use `example.com` and invented
   people. A pull request with real correspondence is closed, not fixed.
2. **No secrets in source or committed config.** Credentials come from the configured secret provider.
3. **Nothing is sent without the owner's confirmation.** Any change that acts on a mailbox (send, archive, label,
   trash) needs a test that proves the owner agreed to it first.
4. **Model answers are closed codes.** A model may choose from a fixed set; its free text is never acted on.
5. **Pin exact dependency versions.** No floating tags, and nothing published less than a day ago.

## Where help is most welcome

- **Connectors (Outlook, Microsoft Teams, Slack).** Xaviour reads Gmail and Google Calendar today. A connector reads
  from a provider and hands events to the engine in `vnext`; it does not decide anything itself. Open a feature
  request first so the shape of the events can be agreed before you write code.
- **Triage improvements.** Better rules, with tests that show what they change and what they must never touch.
- **Interface polish.** The Brief, cards, Ask and the phone layout.
- **Self-hosting.** Setup notes, other model providers, and fixes for anything that assumes AWS.

## Working without a mailbox

The demo harness serves the real Brief page on invented data, with no database, Google account or model:

```
node --import ./apps/web/scripts/register-ts.mjs vnext/tools/demo-harness.ts     # http://localhost:8852
```

Screenshots in issues, pull requests and `docs/assets` must come from it (or from other invented data).

## How a contribution goes

1. Open an issue with the bug report or feature request template, or comment on an existing one, so work is not
   done twice.
2. Fork, branch, and keep the change to one thing.
3. Run the checks below and fill in the pull request template.
4. A maintainer reviews it. Changes that touch sending, permissions or what a model may see get a slower, closer
   review.

## Before you open a pull request

- `pnpm install --frozen-lockfile`
- In `apps/web`: `pnpm test` and `pnpm typecheck`
- In `vnext`: `npm test`
- Say what you changed and what you deliberately did not touch.

## Feedback and direct contact

Not everything needs a pull request. Product feedback, ideas and notes from running Xaviour yourself are welcome
directly: **christopher@xaviour.ai**. Please never include real emails or personal data. Security problems follow
[SECURITY.md](SECURITY.md). Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

By contributing you agree that your contribution is licensed under Apache-2.0.
