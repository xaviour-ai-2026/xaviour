# Screenshots

Every picture here was taken from the demo harness (`vnext/tools/demo-harness.ts`), which runs the real page on
invented data: `.example` senders, made-up people and companies, no mailbox, no model. Nothing from a real inbox may
be added to this folder. To retake them, start the harness and capture at 1440 × 900, scale 2:

```
node --import ./apps/web/scripts/register-ts.mjs vnext/tools/demo-harness.ts     # http://localhost:8852
```

| File | State |
|---|---|
| `brief-desktop.png` | The Brief |
| `brief-card-detail.png` | One card opened: the story, the prepared reply, the calendar |
| `ask-gmail.png` | Ask over Gmail (`/__askg/on`, then ask about car insurance) |
| `consent-eu-bedrock.png` | The notice before the first Brief (`/__consent/off`) |
