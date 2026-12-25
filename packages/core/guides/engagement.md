# Engagement & Messaging

Window-safe omnichannel bots with WhatsApp, Instagram, and web chat on one runtime.

The **`@kuralle-agents/engagement`** package is the channel-agnostic layer for messaging bots: consent, ownership, closed-window recovery, interactive rendering, and broadcasts. Pair it with **`@kuralle-agents/messaging`** (router + pipeline) and **`@kuralle-agents/messaging-meta`** (WhatsApp/Instagram clients).

## One bot, many channels

Write agents and procedures once. Per-channel rules live in **`ChannelPolicy`** adapters — not duplicated bot code.

```typescript
import { createMessagingRouter, InMemoryWindowStore } from '@kuralle-agents/messaging';
import {
  engagement,
  whatsappPolicy,
  webPolicy,
  instagramPolicy,
} from '@kuralle-agents/engagement';

const windowStore = new InMemoryWindowStore();

const { bridge } = engagement({
  policies: [
    whatsappPolicy({ client: whatsapp, selector, windowStore, wabaId }),
    webPolicy(),
    instagramPolicy({ client: instagram, windowStore }),
  ],
  windowStore,
});

createMessagingRouter({
  runtime,
  platforms: { whatsapp, instagram },
  ...bridge,
});
```

Web chat uses **`createKuralleChatRouter`** on the same runtime; `webPolicy()` is the always-open null adapter.

## Window-safe outbound

`createMessagingRouter` builds:

```
[consentGate?] → [ownershipGate?] → closedWindowRecovery → interactiveRenderer → windowGuard (terminal)
```

- **`windowGuard`** is always last and is **not** part of `bridge.outbound`. When the window is closed, free-form text/media/interactive **defer** with no client call.
- **`closedWindowRecovery`** uses each policy’s strategy: WhatsApp templates, Instagram `HUMAN_AGENT` tags (text only), or web `none`.

> **Caution**
>
> Do not add `windowGuard` to `engagement().bridge.outbound` — the router appends it. Duplicating it breaks the terminal-guard invariant.

## Interactive choices

To show buttons or a list, emit an `interactive` event from a tool. **`interactiveRenderer`** turns it into WhatsApp buttons or a list, Instagram quick replies or templates, or web controls:

```typescript
import { defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const showTopics = defineTool({
  name: 'show_topics',
  description: 'Show the topic menu when the customer has not said what they need.',
  input: z.object({ question: z.string() }),
  retryPending: true, // Showing the menu twice is harmless.
  execute: async ({ question }, ctx) => {
    ctx?.emit?.({
      type: 'interactive',
      channel: 'internal',
      payload: {
        nodeId: 'topics', // A name for this menu.
        prompt: question,
        options: [
          { id: 'billing', label: 'Billing' },
          { id: 'support', label: 'Support' },
        ],
      },
    });
    return { shown: true };
  },
});
```

When the customer taps an option, the option's **id** arrives as the next message, so `billing` stays stable when you translate the label. Users can also type an answer, and the agent handles both.

Tell the agent in its instructions when to show the menu and not to repeat the options in text. With a custom `responseMapper`, send menus through `renderChoices`, or include `choices` in the interactive payload. Interactive messages you build yourself are sent as they are.

## Consent, handoff, broadcasts

- **`sessionConsentStore`** + **`consentGate`** — opt-in and opt-out. While a customer is not opted in, the gate defers **every** outbound message, replies included. Customers start opted out, so call `consent.optIn(customerId)` when they agree, or pass `{ defaultOptedIn: true }`. An inbound `STOP` opts the customer out.
- **`sessionOwnershipStore`** + **`ownershipGate`** — while `owner(thread) === 'human'`, the bot does not send and inbound messages do not start a turn.
- **`broadcasts`** — pass **`broadcastPipeline`** into `engagement()` to enable `broadcasts.send()`; policies do not expose clients, so you construct the pipeline for the target platform explicitly.

## Examples

- **Multi-platform server** — `packages/messaging-meta/examples/multi-platform/` (WhatsApp + Instagram webhooks + web SSE, one shared agent; runs offline).
- **Deployable WhatsApp server** — `packages/messaging-meta/examples/whatsapp-server/`: a self-hostable bot wiring `engagement()` + `createMessagingRouter` to a real WhatsApp Cloud API number (bring your own token, no Embedded Signup). Boots on Bun or Node, optional Redis `WindowStore` via `REDIS_URL`. See [Deployment](./deployment.md).

## Dev loop — simulate before you deploy

`createSimulator({ runtime, bridge, channels, windowStore })` drives the **real** router + engagement through fake recording clients — multi-turn conversations across channels with no live model and no live Meta. Use it while you develop and in deterministic tests (`send()` / `window()` / `sends()`).

## Install

```bash
npm install @kuralle-agents/engagement @kuralle-agents/messaging @kuralle-agents/messaging-meta @kuralle-agents/core ai@^7 zod@^4.1.8
```

Package README: [`packages/engagement/README.md`](https://github.com/kuralle/kuralle-agents/blob/main/packages/engagement/README.md).
