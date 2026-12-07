# Roadmap

Where Xaviour is and where it is going. This page is a statement of direction, not a promise of dates.

| Badge | Meaning |
|---|---|
| ✅ Live | Built, tested and running in the managed service at [app.xaviour.ai](https://app.xaviour.ai) |
| 🚧 Next | The phase being worked on now; not usable yet |
| 🗓️ Planned | Not started. Scope may change. Help is welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) |

## At a glance

| Phase | Focus | Status |
|---|---|---|
| 1 | Core email and calendar | ✅ Live |
| 2 | Native mobile apps | 🚧 Next |
| 3 | Voice-first Brief and reply | 🗓️ Planned |
| 4 | Multi-channel and tabless browser | 🗓️ Planned |
| 5 | Adaptive self-learning engine | 🗓️ Planned |

## Phase 1: Core email and calendar · ✅ Live

The foundation: one mailbox read well, with every action confirmed by its owner.

- Gmail and Google Calendar sync
- Deterministic rules first, closed-code model triage only where rules cannot decide
- The Brief, Waiting, People and Handled views
- Ask, including Ask over Gmail with the sources shown
- Prepared replies, sent only after you approve
- Daily spend caps, per user and for the whole service
- Scoped API tokens for connected apps (`read` / `act`, never `send`): see
  [docs/LUMEN_INTEGRATION.md](docs/LUMEN_INTEGRATION.md)

## Phase 2: Native mobile apps · 🚧 Next

The Brief in your pocket.

- iOS and Android companion apps
- Push briefs when something needs you
- Instant swipe triage
- Biometric confirmation before a send

## Phase 3: Voice-first Brief and reply · 🗓️ Planned

Hands-free, for the moments you cannot look at a screen.

- A spoken morning briefing
- Conversational follow-up questions
- Replies drafted by voice, still sent only after your confirmation
- Spend and allowance guardrails for voice, as for text

## Phase 4: Multi-channel and tabless browser · 🗓️ Planned

One Brief across the places work arrives.

- Microsoft Outlook / Microsoft 365
- Microsoft Teams
- Slack
- Deep integration with the Lumen tabless browser

Connectors are the best place for outside contributions: a connector reads from a provider and hands events to the
engine; it decides nothing itself.

## Phase 5: Adaptive self-learning engine · 🗓️ Planned

From rules you state to preferences Xaviour notices, always visible and reversible.

- Today: explicit rules (a sender's domain plus a closed kind of thing) that you can see, pause or forget
- Planned: implicit behavioural learning from reply latency, how much you edit a draft, sender relationship
  graphs, and long-term memory of commitments

## What will not change

- Nothing is sent without your confirmation.
- Model answers are closed codes; free text from a model is never acted on.
- What Xaviour has learned about you stays visible, pausable and forgettable.
