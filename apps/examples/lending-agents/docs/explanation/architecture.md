---
title: Architecture
description: How the apps are built, and why code decides what is allowed while the model decides what to say.
type: explanation
---

# Architecture

The design rests on one division of work. **Code decides what is true and what is allowed. The model decides what the customer means and how to say things.** Amounts, dates, contact hours, identity and consent live in code. Intent, language and tone live in the model.

This is also why there are no regular expressions or word lists in the project. A list of forbidden phrases misses a threat written in Hinglish and blocks an innocent sentence that contains the wrong word. Rules that can be exact are checked on data, such as a date or a tool call. Rules about meaning are checked by a model that reads meaning.

## The path of a message

```text
Customer ── your gateway ── POST /messages ── session lock ── Kuralle runtime ── reply
                                                                   │
                                                      tools ── your systems API
```

1. Your gateway sends the message with its id.
2. The app takes a lock on the conversation, which holds across processes, and records the message.
3. Kuralle runs the turn. The model calls tools, and the tools call your systems.
4. The output guard and the claim validator check the reply.
5. The app records the reply and returns it.

## The path of an outreach message

Business events, promises and customer requests become rows in the `outreach` table. A worker claims a due row and asks two questions just before sending: is this still needed, and may we write now? A customer who paid an hour ago hears nothing. A message due at night waits for the morning.

Writing and delivering are separate steps. Once written, the text is stored, so a failed delivery is retried with the same words and the same key.

A database table does this job, so there is no queue to operate.

## What happens when a process dies

Kuralle saves each step of a turn. The app notes which message the turn answers. When a process dies, the next message, a retry or the worker continues the turn from its saved steps and stores the reply for whoever asks.

We tested this by killing the container four seconds into a dispute. Once it was back, the first retry returned the full answer in 6 seconds, and the loan system held one dispute.

The caller has to retry. If your gateway gives up after a dropped connection, the reply is stored but the customer never sees it.

## Why three deployments and one codebase

The apps share the platform, the lender's details and most tools, so one fix reaches all three. They deploy separately because they differ in risk and in who may change them. Each has its own database, since Kuralle recovers every interrupted conversation it finds in a store and must not find those of another agent.

## Costs of this design

- **Replies are not streamed.** The guard needs the whole reply before the customer sees any of it. Most replies took 3 to 10 seconds in our runs, which suits messaging and not voice.
- **Each reply takes several model calls.** The guard and the validator read every reply.
- **The guard makes mistakes.** It blocked harmless replies during development, and the customer then sees a fixed apology in English and Hindi. The guard cases in each evaluation exist to catch this.
- **One conversation per customer and app.** A customer with two loans needs a change to the loan lookup.

## Where things are

| Path | Contents |
|---|---|
| `src/apps/` | The three agents, their shared tools and prompts |
| `src/platform/` | HTTP, conversations, outreach, storage, contact policy |
| `src/systems/` | Clients for your systems |
| `src/evals/`, `src/learning/` | Evaluations and the learning loop |
| `src/mock-systems/` | The stand-in loan system, CRM and gateway |
