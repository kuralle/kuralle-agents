---
title: HTTP API
description: Endpoints your backend calls on each app.
type: reference
---

# HTTP API

Every app serves the same API. All paths except `/health` need `Authorization: Bearer <SERVICE_TOKEN>`. Bodies are JSON, up to 64 KB.

Conversation paths start with `/v1/conversations/:customerId`. A customer has one conversation per app.

## `POST /messages`

Answers a customer message.

| Field | Type | Notes |
|---|---|---|
| `messageId` | string, 1 to 200 characters | Unique per customer. A repeat returns the first reply |
| `text` | string, 1 to 4,000 characters | |

```json
{ "status": "replied", "reply": "Theek hai, kal shaam 6 baje yaad dila dungi.", "footer": "Nimbus Finance. ..." }
```

| Response field | Meaning |
|---|---|
| `status` | `replied`, or `with_human` when a person has the conversation |
| `reply` | Text for the customer. Empty when a person already had the conversation |
| `footer` | Fixed text to send along where your rules require it. The model never writes it |

Replies are complete, not streamed. In our test runs, most took 3 to 10 seconds. A turn stops after 60 seconds.

## `GET /messages`

Returns the full record, oldest first. It is never shortened.

```json
{
  "messages": [
    { "key": "CUST-2001:in:m1", "customerId": "CUST-2001", "direction": "inbound", "text": "haan", "tools": [], "at": "2026-12-26T05:30:00.000Z" }
  ]
}
```

## `POST /outreach`

Reports a business event. The worker writes and sends the message when it is allowed. Returns `202`.

| Field | Type | Notes |
|---|---|---|
| `eventId` | string | A repeat is ignored |
| `reason` | string | See the table below |
| `details` | object, optional | Facts for the agent |
| `runAt` | ISO 8601 date-time with offset, optional | Defaults to now |

A new event replaces one that is still waiting with the same reason.

| App | Reasons |
|---|---|
| `pre-due` | `upcoming_instalment`, `due_today` |
| `post-due` | `instalment_overdue`, `promise_due`, `promise_missed` |
| `sales` | `new_enquiry`, `application_not_finished` |

The apps schedule `promise_due`, `promise_missed`, `application_not_finished` and `requested_by_customer` themselves.

## `POST /feedback`

Stores evidence for the learning loop. Returns `201`.

| Field | Type | Notes |
|---|---|---|
| `feedbackId` | string | Unique per app. A repeat is ignored |
| `kind` | `rating` or `outcome` | What someone thought, or what happened later |
| `value` | string, up to 200 characters | For example `down` or `promise_kept` |
| `comment` | string, up to 2,000 characters, optional | |

## `POST /resume`

Gives a conversation back to the agent. Takes `resolution`, a string of up to 2,000 characters.

## `GET /health`

Returns `{"status":"ok","app":"post-due"}` when the app and its database work.

## Errors

| Status | Meaning | Retry |
|---|---|---|
| `400` | The body is invalid. `reason` errors list the allowed values | No |
| `401` | The token is missing or wrong | No |
| `404` | Your systems do not know the customer | No |
| `409` | Another message in the conversation is being answered | Yes, after `Retry-After` |
| `413` | The body is too large | No |
| `500` | The turn failed | Yes, with the same `messageId` |
| `502` | One of your systems did not answer | Yes, with the same `messageId` |

`400` and `401` errors from checks before the handler are plain text. The others are JSON with an `error` field.
