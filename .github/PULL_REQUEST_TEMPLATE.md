## What this changes

## What it deliberately does not touch

## How it was checked
- [ ] `apps/web`: `pnpm test` and `pnpm typecheck`
- [ ] `vnext`: `npm test`
- [ ] No real mail, names, addresses or secrets in code, tests, fixtures or screenshots
- [ ] Any change that acts on a mailbox (send, archive, label, trash) has a test proving the owner confirmed first
- [ ] New or updated dependencies are pinned to exact versions

By opening this pull request you agree that your contribution is licensed under Apache-2.0.
