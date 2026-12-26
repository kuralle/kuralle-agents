---
title: Your first recovery conversation
description: Run the post-due agent, agree a promise to pay in Hinglish and see it recorded in the loan system.
type: tutorial
---

# Your first recovery conversation

In this tutorial you play a customer whose instalment is late. You will agree a payment with the agent, then see the promise in the loan system and the follow-ups it scheduled.

**Time:** about 15 minutes, most of it the first image build.

**You need:** a copy of the [Kuralle repository](https://github.com/kuralle/kuralle-agents), Docker with Compose, `curl`, an OpenAI API key and a Parasail API key.

## Step 1: Add your keys

Open the example and copy its settings:

```bash
cd apps/examples/lending-agents
cp .env.example .env
```

Open `.env` and set `OPENAI_API_KEY` and `PARASAIL_API_KEY`. For `SERVICE_TOKEN`, paste the output of this command:

```bash
openssl rand -hex 32
```

## Step 2: Start everything

```bash
docker compose up --build --detach --wait
```

This starts the three agents, a Postgres server and a stand-in for the lender's systems. The command returns when every agent is healthy.

Check the post-due agent:

```bash
curl http://127.0.0.1:8082/health
```

You should see:

```json
{"status":"ok","app":"post-due"}
```

## Step 3: Say hello as Vikram

Load your token into the shell:

```bash
export SERVICE_TOKEN=$(grep '^SERVICE_TOKEN=' .env | cut -d= -f2)
```

Send the first message:

```bash
curl http://127.0.0.1:8082/v1/conversations/CUST-2001/messages \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"messageId":"m1","text":"haan main Vikram bol raha hu"}'
```

The reply takes a few seconds. The wording changes from run to run, but the agent answers in Hinglish, names the late instalment and asks what happened. The amount is ₹4,200: a ₹3,900 instalment and a ₹300 late payment charge.

The agent mentioned the loan only because you said you are Vikram. Until then, the loan tools refuse to answer.

## Step 4: Offer a payment

```bash
curl http://127.0.0.1:8082/v1/conversations/CUST-2001/messages \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"messageId":"m2","text":"payout late hai, 4 din baad 2000 de dunga"}'
```

The agent repeats ₹2,000 and the date, and asks you to confirm. Nothing is recorded yet.

## Step 5: Say yes

```bash
curl http://127.0.0.1:8082/v1/conversations/CUST-2001/messages \
  -H "authorization: Bearer $SERVICE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"messageId":"m3","text":"haan sahi hai"}'
```

The agent confirms that the promise is recorded. If it asks you to confirm once more, send another yes with a new `messageId`, such as `m4`.

## Step 6: See what changed

Ask the stand-in loan system what it received:

```bash
curl http://127.0.0.1:4000/activity -H "authorization: Bearer local-systems-token"
```

In the output, `promises` holds one entry for loan `LN-601` with the amount `2000`.

The agent also planned two follow-ups. List them:

```bash
docker compose exec postgres psql -U postgres post_due -c "SELECT reason, status, run_at FROM outreach ORDER BY run_at"
```

You see `promise_due` on the promised day and `promise_missed` the day after. Before sending each one, the worker checks whether the payment has arrived and skips the message if it has.

## Step 7: Send the same message twice

Run the command from step 5 again. You get the same reply at once, and `promises` still holds one entry. A network retry can never record a second promise.

## Clean up

```bash
docker compose down --volumes
```

## What you built

You ran a recovery conversation from first contact to a recorded promise. You saw that identity comes first, that a promise needs a yes, and that repeats are harmless.

## Next steps

- Try `CUST-2002`, who has already paid with reference `UPI-778812`, or `CUST-2003`, who writes in Hindi.
- [Connect your own systems](../how-to/connect-your-systems.md) in place of the stand-in.
- Read [how the pieces fit together](../explanation/architecture.md).
