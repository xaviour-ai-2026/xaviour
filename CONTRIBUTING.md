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

- **Connectors.** Xaviour reads Gmail today. Outlook, Teams and Slack connectors are wanted. A connector reads from a
  provider and hands events to the engine in `vnext`; it does not decide anything itself.
- **Triage improvements.** Better rules, with tests that show what they change and what they must never touch.
- **Self-hosting.** Setup notes, other model providers, and fixes for anything that assumes AWS.

## Before you open a pull request

- `pnpm install --frozen-lockfile`
- In `apps/web`: `pnpm test` and `npx tsc --noEmit -p .`
- In `vnext`: `node --test "tests/*.test.ts"`
- Say what you changed and what you deliberately did not touch.

By contributing you agree that your contribution is licensed under Apache-2.0.
