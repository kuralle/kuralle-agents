---
title: Agents and tools
description: What each agent can do, the checks in code, and the limits on contact.
type: reference
---

# Agents and tools

## Tools

| Tool | Pre-due | Post-due | Sales | Effect |
|---|---|---|---|---|
| `confirm_identity` | Yes | Yes | | Records who is writing |
| `get_loan` | Yes | Yes | | Reads the loan |
| `check_payment` | Yes | Yes | | Looks up a payment reference |
| `create_payment_link` | Yes | Yes | | Creates a link |
| `request_hardship_review` | Yes | Yes | | Opens or updates a review |
| `open_dispute` | | Yes | | Opens a dispute |
| `get_enquiry`, `get_products`, `get_advisor_slots` | | | Yes | Read sales data |
| `find_amount_for_instalment` | | | Yes | Finds the loan that fits a monthly budget |
| `send_application_link` | | | Yes | Creates a link and plans one follow-up two days later |
| `record_not_interested` | | | Yes | Stops follow-ups |
| `schedule_message` | Yes | Yes | Yes | Plans a message at a time the customer chose |
| `change_contact_preferences` | Yes | Yes | Yes | Stops, pauses or limits contact |
| `ask_colleague_to_take_over` | Yes | Yes | Yes | Hands over to a person |

## Procedures

A procedure is a Kuralle construct that collects details and guards an action.

| Procedure | App | Action | Needs a yes in a later message |
|---|---|---|---|
| `due_day_change` | Pre-due | `confirm` | Yes |
| `promise_to_pay` | Post-due | `record` | Yes |
| `advisor_call` | Sales | `book` | Yes |
| `qualification` | Sales | `check` | No, it only reads |

Kuralle checks that the customer wrote after the details last changed. It does not check that they said yes, which is left to the model.

## Checks in code

| Check | Rule |
|---|---|
| Identity, post-due | Loan tools refuse until the person says they are the customer |
| Identity, pre-due | Loan tools refuse once someone says they are not the customer |
| Scheduling | `schedule_message` works only while answering a customer, so a reminder cannot schedule the next one |
| Handover | A customer who asks for a person gets one. Otherwise the agent may be sent back once, to a tool that fits |
| Output guard | A model reads each reply for threats, shaming, false promises and requests for secrets, and blocks a match. It also blocks when the check itself fails |
| Claim validator | A model compares each reply with the procedures, so an action is not claimed before it ran |

## Contact limits

| App | Hours, local time | Messages the business starts per day |
|---|---|---|
| `pre-due`, `post-due` | 08:00 to 19:00 | 1 |
| `sales` | 09:00 to 19:00 | 1 |

The worker applies these limits just before sending. Preferred hours narrow them, and a pause or a stop overrides them. A message the customer asked for is sent at the time they chose, unless they have since stopped messages.

The limits do not apply to replies.

## Models

| Use | Model | Setting |
|---|---|---|
| Replies, guards, memory, simulated customers | `gpt-6-luna` through the OpenAI Responses API | `reasoning.effort: "none"` on every request |
| Judge and lesson writer | `deepseek-ai/DeepSeek-V4.1-Flash-1214` through Parasail | |

Parasail needs the full model id with the `deepseek-ai/` prefix.
