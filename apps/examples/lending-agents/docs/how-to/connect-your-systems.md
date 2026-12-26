---
title: Connect your systems
description: Replace the stand-in loan system, CRM and message gateway with your own.
type: how-to
---

# Connect your systems

The agents reach your loan system, CRM and message gateway through one HTTP API, the *systems API*. You connect them by serving that API in front of what you already run.

## Before you start

You need a service that can reach your loan system and CRM, and a gateway that can send messages on WhatsApp, SMS or in your app. Keep the [systems API reference](../reference/systems-api.md) open.

## 1. Serve the systems API

Implement the endpoints for the apps you deploy. `src/mock-systems/api.ts` is a complete working example in under 200 lines.

Keep three rules:

- **Honour the `Idempotency-Key` header on every `POST`.** Repeat the first answer when a key returns. The agents retry failed requests with the same key.
- **Enforce your own limits.** Return `{"outcome":"rejected","reason":"..."}` when a promise is too small or too late. The agent explains the reason to the customer.
- **Return approved wording in `approvedConsequences`.** The agent says nothing else about what follows a missed payment.

If your existing API has a different shape, change the clients in `src/systems/` instead. Each one is a thin mapping, and no agent code depends on the paths.

## 2. Point the app at your service

```bash
SYSTEMS_API_URL=https://systems.internal.example
SYSTEMS_API_TOKEN=your-token
```

## 3. Pass customer messages in

When a customer writes, call the app from your gateway's webhook handler:

```bash
curl https://post-due.internal.example/v1/conversations/CUST-2001/messages \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"messageId":"wamid.123","text":"kal pay kar dunga"}'
```

Send `reply` to the customer, with `footer` where your rules require it. Use the gateway's own message id as `messageId`, and retry with the same id after a `409`, a `5xx` or a dropped connection. A retry returns the reply that belongs to that message.

Authenticate the customer in your gateway before you choose the customer id in the path. The app trusts the caller that holds `SERVICE_TOKEN`.

## 4. Report business events

Tell the app when something happens, and it decides when to write:

```bash
curl https://post-due.internal.example/v1/conversations/CUST-2001/outreach \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"eventId":"overdue-2027-01","reason":"instalment_overdue"}'
```

Name the event in `eventId`. Reporting the same event twice sends one message.

## 5. Receive handoffs

When a conversation needs a person, the app calls `POST /handoffs` with a summary and the recent messages. Create a ticket there. Then follow [take over a conversation](../runbooks/take-over-a-conversation.md).

## 6. Report outcomes

Send what happened later, such as a kept promise. The learning loop uses it as evidence:

```bash
curl https://post-due.internal.example/v1/conversations/CUST-2001/feedback \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"feedbackId":"ptp-881","kind":"outcome","value":"promise_kept"}'
```

## Check the connection

Send a message for a test customer. A `404` means your service does not know the customer. A `502` means it did not answer, or answered in a different shape; the app's log names the path and the field.
