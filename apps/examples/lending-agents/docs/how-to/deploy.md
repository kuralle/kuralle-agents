---
title: Deploy to production
description: Build the image, give each app its database, run web and worker processes, and schedule learning.
type: how-to
---

# Deploy to production

One image runs all three apps. The `APP` variable selects the app and `ROLE` selects what the process does.

## Before you start

- [Connect your systems](connect-your-systems.md).
- Replace the fictional lender in `src/lender.ts`: name, assistant name and grievance officer.
- Have your compliance team review [the conduct rules](../explanation/conduct-rules.md), the prompts in `src/apps/` and the contact hours.
- Confirm that you may send conversation data to OpenAI and Parasail. Replies use OpenAI. Reviews send whole transcripts to Parasail.

## 1. Build and check

```bash
bun install
(cd ../../.. && bun run build:packages)
bun run typecheck
bun run test
docker compose up --detach --wait postgres
bun run test:integration
bun run eval
docker build -f Dockerfile -t registry.example/lending-agents:1.0.0 ../../..
```

Run these in `apps/examples/lending-agents`. The two test commands check the rules in code. `bun run eval` holds live conversations with the models and exits with an error if a scenario fails.

## 2. Create one database per app

Create three Postgres databases, such as `pre_due`, `post_due` and `sales`. The apps create their tables when they start. Never point two apps at the same database: the recovery of interrupted conversations would mix them up.

## 3. Run each app

Run two kinds of process per app, both from the same image:

| Process | `ROLE` | Replicas | Exposed |
|---|---|---|---|
| API | `web` | Two or more | Inside your network, on `PORT` |
| Worker | `worker` | One or more | No |

Set the variables listed in [configuration](../reference/configuration.md), and keep the keys and tokens in your secret manager. Several workers are safe, because each due message is claimed by one of them.

Give a process **at least 70 seconds** to stop. On `SIGTERM` it finishes the replies in progress, and a turn may take up to 60.

Point health checks at `GET /health`, which also checks the database.

## 4. Schedule learning

Run these once a day for each app, from the same image and with the same variables plus `PARASAIL_API_KEY`:

```bash
node dist/learning/cli.js review
node dist/learning/cli.js propose
```

Proposals wait for a person. See [approve new lessons](../runbooks/approve-lessons.md).

## 5. Set alerts

The apps log one JSON object per line. Alert on these events:

| Event | Meaning |
|---|---|
| `handoff_failed` | A customer was told that a colleague will continue, but your system did not get the handoff |
| `outreach_failed` | A planned message could not be written or delivered. It is tried five times |
| `request_failed` | A customer message got no reply |
| `recovery_loop_failed` | An interrupted conversation could not be finished |
| `playbook_refresh_failed` | New lessons are not reaching this process |

## 6. Decide how long to keep records

`conversation_messages` keeps every message, and nothing deletes it for you. RBI's directions ask for six months from the call, longer while a case is before a court. Set the period with your compliance team and delete older rows with a scheduled job.

## Roll back

Deploy the previous image tag. To undo lessons without a deployment, use the rollback step in [approve new lessons](../runbooks/approve-lessons.md).
