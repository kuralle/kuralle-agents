---
title: Approve new lessons
description: Review, approve, reject or roll back what an agent proposes to learn.
type: runbook
owner: Head of customer operations
review: Every six months
---

# Approve new lessons

## Purpose

Decide whether lessons drawn from past conversations may change how an agent talks with customers.

## Scope

Covers proposals for `pre-due`, `post-due` and `sales`. Changes to prompts, tools or contact hours go through a normal code release.

## Roles and responsibilities

| Role | Responsibility |
|---|---|
| Reviewer | Reads the proposal and decides |
| Compliance | Is consulted on every `post-due` proposal |
| Engineer on call | Runs the commands if the reviewer has no access |

## Prerequisites

- Shell access to a container of the app, with `DATABASE_URL`, `OPENAI_API_KEY` and `PARASAIL_API_KEY` set.
- `review` and `propose` have run. See [deploy to production](../how-to/deploy.md).

## Procedure

1. List the playbooks.

   ```bash
   node dist/learning/cli.js list
   ```

2. Find the entry with `"status": "proposed"`. If there is none, stop here.
3. Read `evaluation.reason`. It compares the proposal with the lessons in use.
4. Read each lesson as if it applied to every customer.
5. Reject the proposal if any lesson adds pressure, names a person, states an amount or loosens a rule.

   ```bash
   node dist/learning/cli.js reject 3 --by "Your Name"
   ```

6. Otherwise, approve it.

   ```bash
   node dist/learning/cli.js approve 3 --by "Your Name"
   ```

7. Read ten conversations from the next day.
8. If they are worse, go back to an earlier version. Use `0` for no lessons at all.

   ```bash
   node dist/learning/cli.js rollback 2 --by "Your Name"
   ```

## Expected outcome

`list` shows one `active` version with your name in `decidedBy`. Running apps use it within 30 seconds, without a restart.

## Troubleshooting

| Message | What to do |
|---|---|
| `not_enough_reviews` | Wait. A proposal needs five new reviews |
| `nothing_to_change` | No action. The current lessons still fit |
| `Version 3 is not proposed.` | Someone has decided already, or the proposal failed its evaluation. Run `list` |
| A conversation still follows a lesson you rolled back | The agent is copying its own earlier replies in that conversation. New conversations are not affected |
| A proposal is `rejected` and `decidedBy` is empty | It broke a scenario in the evaluation. `evaluation.reason` names it |

## Revision history

| Date | Change |
|---|---|
| 26 December 2026 | First version |
