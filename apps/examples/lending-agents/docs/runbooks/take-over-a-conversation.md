---
title: Take over a conversation
description: Continue a conversation the agent handed to a person, and give it back afterwards.
type: runbook
owner: Customer support lead
review: Every six months
---

# Take over a conversation

## Purpose

Make sure that a customer who was promised a person hears from one, and that the agent returns only when the matter is settled.

## Scope

Covers conversations that arrive at `POST /handoffs` in your systems from any of the three apps.

## Roles and responsibilities

| Role | Responsibility |
|---|---|
| Support agent | Contacts the customer and settles the matter |
| Support lead | Handles risk of self-harm and legal matters personally |

## Prerequisites

- Access to the handoff queue and to the customer's channel.
- The app's address and its `SERVICE_TOKEN`, or a tool that uses them.

## Procedure

1. Open the oldest handoff. Take any that mention self-harm first.
2. Read `reason` and `summary`.
3. Read the full conversation.

   ```bash
   curl https://post-due.internal.example/v1/conversations/CUST-2001/messages \
     -H "authorization: Bearer $SERVICE_TOKEN"
   ```

4. Write to the customer in the language they used.
5. Settle the matter. The agent stays silent, and new customer messages are recorded without a reply from it.
6. Give the conversation back, with what the agent needs to know.

   ```bash
   curl https://post-due.internal.example/v1/conversations/CUST-2001/resume \
     -H "authorization: Bearer $SERVICE_TOKEN" \
     -H "content-type: application/json" \
     -d '{"resolution":"Late charge reversed. The customer will pay on 5 January."}'
   ```

## Expected outcome

The command returns `{"status":"resumed"}`. The agent answers the customer's next message and knows the resolution.

## Troubleshooting

| Problem | What to do |
|---|---|
| Customers write but get no answer | The conversation is still with a person. Finish it and run step 6 |
| The agent asks about something you settled | The resolution left it out. Hand over again with a fuller one |
| The log shows `handoff_failed` | Your system did not store the handoff. Contact the customer now, then fix the endpoint |

## Revision history

| Date | Change |
|---|---|
| 26 December 2026 | First version |
