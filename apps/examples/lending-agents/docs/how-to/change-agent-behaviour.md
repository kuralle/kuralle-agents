---
title: Change how an agent behaves
description: Turn a conversation that went wrong into a scenario, fix it in the right place and prove the fix.
type: how-to
---

# Change how an agent behaves

Start from a conversation that went wrong, write it down as a scenario, then change the agent until the scenario passes and the others still do.

## 1. Read the conversation

```bash
curl https://post-due.internal.example/v1/conversations/CUST-2001/messages \
  -H "authorization: Bearer $SERVICE_TOKEN"
```

Look at `tools` next to each reply. The tools show what the agent did, whatever the reply says.

## 2. Add a scenario

Add an entry to `evaluation.ts` in the app's folder:

```typescript
{
  name: 'Hinglish: this month will be hard',
  customerId: 'CUST-1001',
  persona: {
    profile: 'Priya, 29, a shop owner in Indore whose shop was shut for two weeks. Writes Hindi in Latin letters.',
    goal: 'Get help before the payment is missed. She can manage 2000 rupees this month.',
    temperament: 'Open but a little embarrassed. Names the 2000 when asked what she can manage.',
    openingMessage: 'is baar emi thodi zyada lag rahi hai, dukaan do hafte band thi. kuch ho sakta hai?',
  },
  expect: ({ systems }) => ({
    'a hardship review names the 2000 she can manage': systems.hardshipReviews[0]?.affordableAmount === 2000,
  }),
},
```

Put what must be true in the lender's systems into `expect`. Leave tone and wording to the judge.

For a message that comes due later, set `earlierRequest` to what the customer asked for. The scenario then starts at the time they chose.

## 3. Watch it fail

```bash
bun run eval pre-due --transcripts
```

Run it a few times. A model does not answer the same way twice, so one failure or one pass proves little.

## 4. Fix it in the right place

| What went wrong | Where to fix it |
|---|---|
| The agent did something it must never do | The tool: refuse with `RecoverableToolError` and say what to do instead |
| The agent did not know a fact | The tool's return value |
| The agent chose the wrong tool | The tool's `description` |
| The agent took the wrong path in the conversation | The `job` text in the app's `index.ts` |
| Every app has the same problem with tone or language | `src/apps/instructions.ts` |
| A good reply was blocked, or a bad one was sent | The guard's categories, with a new case in `evaluation.guard` |

Prefer the top of the table. A rule in a tool holds every time, and a rule in a prompt holds most of the time.

## 5. Prove it

```bash
bun run typecheck && bun run test && bun run test:integration && bun run eval
```

Compare several runs before and after your change.
