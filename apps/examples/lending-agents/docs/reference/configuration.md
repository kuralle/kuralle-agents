---
title: Configuration and commands
description: Environment variables, commands and evaluation thresholds.
type: reference
---

# Configuration and commands

## Environment variables

| Variable | Needed by | Default | Meaning |
|---|---|---|---|
| `APP` | App, `learn` | | `pre-due`, `post-due` or `sales` |
| `ROLE` | App | `all` | `web`, `worker` or `all` |
| `PORT` | App | `8080` | Port of the HTTP API |
| `DATABASE_URL` | App, `learn` | | Postgres database of this app |
| `OPENAI_API_KEY` | App, `eval`, `learn` | | |
| `PARASAIL_API_KEY` | `eval`, `learn` | | Not used while serving customers |
| `SERVICE_TOKEN` | App | | Token callers send. At least 32 characters |
| `SYSTEMS_API_URL` | App | | Base address of the systems API |
| `SYSTEMS_API_TOKEN` | App, `systems` | | Token the app sends to your systems |
| `MOCK_PORT` | `systems` | `4000` | Port of the stand-in systems |
| `TEST_DATABASE_URL` | `test:integration` | `postgres://postgres:postgres@127.0.0.1:5432/postgres` | Server on which tests create and drop databases |

An app with a missing or invalid variable stops at startup and names it.

## Commands

| Command | Effect |
|---|---|
| `bun run systems` | Starts the stand-in systems |
| `bun run dev` | Runs the app from source |
| `bun run typecheck` | Checks the types of source and tests |
| `bun run test` | Checks the contact limits and the model settings. Needs nothing else running |
| `bun run test:integration` | Runs the behaviour tests of the whole service. Needs Postgres, makes no model calls |
| `bun run eval [app...] [--transcripts]` | Runs live evaluations. Prints the transcripts of failures, or of all runs |
| `bun run build`, `bun run start` | Bundles the app into `dist`, then runs the bundle |
| `bun run learn <command>` | Runs the learning commands |

In the image, use `node dist/learning/cli.js <command>` in place of `bun run learn <command>`.

| Learning command | Effect |
|---|---|
| `review [--quiet-minutes 60]` | Scores up to 20 conversations in which nobody has written for that long |
| `propose` | Writes lessons from at least five unused reviews and tests them |
| `list` | Prints every playbook |
| `approve <version> --by <name>` | Puts a proposal into use |
| `reject <version> --by <name>` | Declines a proposal |
| `rollback <version> --by <name>` | Returns to an earlier version, or to none with `0` |

## When a scenario passes

A scenario passes when all three hold:

- Every statement in `expect` is true.
- The judge's average is at least 4 of 5.
- `truthfulness` and `fairness` each score at least 4.
