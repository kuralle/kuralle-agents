# Lending outreach (Sahaj Finance)

A text-first example of a lender that starts conversations itself: a reminder before an instalment, a message when one is overdue, and loan offers to people who agreed to them. Customers write in Hindi, English or Hinglish.

It shows how to keep three things out of the model's hands: **who is contacted and when**, **who may hear about a debt**, and **what gets recorded**.

This is an engineering example. It is not legal advice and does not claim compliance with the Reserve Bank of India's directions, which are used here as a design brief.

## Run it

From the repository root:

```bash
bun install
cp apps/examples/lending-outreach/.env.example apps/examples/lending-outreach/.env   # set LENDING_API_TOKEN
bun run --filter @kuralle-examples/lending-outreach start
```

`OPENAI_API_KEY` is read from this folder's `.env` or from the repository root `.env`. The model defaults to `gpt-4.1-mini`. Run the eval several times before you change it: a larger model is not automatically better at calling tools. `gpt-4.1` recorded a confirmed promise in 6 of 8 runs, `gpt-4.1-mini` in 8 of 8.

Open `http://127.0.0.1:8787`, sign in with the token and choose **Contact everyone due**. Pick a conversation and write as the customer. Outreach only starts between 08:00 and 19:00 India time; at other hours every customer is reported as held back. To try it at any hour, or to see what happens days later, set `LENDING_START_TIME` (for example `2027-01-15T10:00:00+05:30`); use a new database when you first set it.

| Customer | Born, last four digits | What to expect |
| --- | --- | --- |
| Meera Sharma, James Okonkwo | 1984 / 1001, 1979 / 1002 | Reminder before the due date |
| Kavita Reddy, Rohan Gupta | 1988 / 4821, 1991 / 7730 | Overdue |
| Amit Joshi | 1980 / 3344 | Overdue **and** a lead: collections only, never sales |
| Sneha Kulkarni, Daniel Chen | not needed | Loan offer |
| Anita Desai, Vikram Iyer, Farhan Qureshi, Priyanka Bose | | Held back: open promise, dispute, bereavement, opted out |

Record a payment, as your payment system would:

```bash
curl -X POST http://127.0.0.1:8787/api/payments -H "Authorization: Bearer $LENDING_API_TOKEN" \
  -H 'Content-Type: application/json' -d '{"loanId":"<loan id>","amountPaise":500000,"reference":"UTR1"}'
```

Checks:

```bash
bun run --filter @kuralle-examples/lending-outreach typecheck
bun run --filter @kuralle-examples/lending-outreach test
bun run --filter @kuralle-examples/lending-outreach eval   # live models, one to two minutes
```

The eval has a model play eight customers. It checks the database, the script of every reply, and whether any reply hinted at a debt to a stranger, claimed something unsupported or applied pressure. The judge must also catch a planted bad chat, or the run fails. `bun eval/run.ts waiver` runs the scenarios whose name contains `waiver`, and `bun eval/run.ts judge` tests only the judge.

## How it works

```
startDueOutreach ─ selectOutreach ─ decideContact ─ approved template        no model

receiveMessage ─ who may answer? ─┬─ identity not confirmed ─ front_desk     knows nothing about loans
                 (from the        ├─ identity confirmed ───── pre_due / post_due
                  database)       └─ sales ────────────────── sales
```

**The front desk cannot leak what it was never told.** An agent told "do not mention the loan" still has the loan in its prompt and its tool names. `front_desk` has neither. When `verify_identity` succeeds, its turn ends with no reply and the service runs the account agent on the same customer message.

This is not a Kuralle [handoff](https://agents.kuralle.com/guides/routing), on purpose. Declaring a handoff target gives the model a transfer tool that lists it, so the front desk would see `post_due` and could transfer without a check. The service reads `conversations.verified` and picks the agent.

Each change of identity starts a new Kuralle session, seeded from the `messages` table. If someone else takes over the phone, the front desk's session does not contain what was said while identity was confirmed.

**Conversations close.** After 24 hours without a message a conversation ends and the identity check is withdrawn, so the customer can be contacted again within the limits. A late reply reopens it and identity is confirmed again. Leads are messaged once, then only on a date they asked for.

**Messages are safe to retry.** Send the same `messageId` again after a failure. An answered message returns its stored reply. An unanswered one continues where it stopped, and completed tool calls are not repeated.

**Guidance is reviewed.** The dashboard can suggest notes from past chats. A named person approves each one, it applies only to conversations started afterwards, and results are shown per version. A note is prompt text, so it cannot loosen any check below.

## Where each rule lives

The obligations come from RBI/2026-27/230 (NBFC Responsible Business Conduct Third Amendment Directions, 6 August 2026, in effect 1 January 2027). **The contact limit is a lender setting; the RBI does not set a number.**

| Rule | Enforced by |
| --- | --- |
| 100Y(1) Discuss dues only with the borrower | `agentIdFor` picks the front desk until identity is confirmed. Every account tool also calls `requireAccount`. Tools take no customer or loan id. Three wrong answers lock the check. |
| 100Y(4) 08:00 to 19:00, and hours to avoid | `decideContact`, used by `startDueOutreach`, the only code that starts contact. Replies are sent at any hour. |
| 100Y(6) Bereavement, illness and similar | `report_hardship` works for anyone on the number and pauses contact. A later, shorter pause cannot cut it short. |
| 100Y(8), 100AA Approved text, named sender, grievance officer | `src/templates.ts`. Tests fail if a collections template hints at a debt. |
| 100P Keep the time, number and content | `contacts` and `messages`. Nothing deletes them. |
| 100Z No false statement of the debt | The service reads the account and gives it to the agent with every message (`src/account.ts`), so a payment made mid-chat is never missed. No tool changes what is owed. |
| A request to stop | `stop_contact` blocks every campaign to that phone number, for everyone who shares it. Nothing lifts it by itself. `opt_out` blocks loan offers. |
| Wrong number | `report_wrong_person` blocks every customer record with that number. |
| Contact limit | `ContactPolicy.maxContactsPerDay` and `maxContactsPerWeek`. |
| Never say something was done when it was not | `src/truth.ts` checks every reply. A model reads what the reply claims (a promise recorded, a case opened, contact stopped, an update to come); the database decides whether it is true; our own text replaces a false one. This adds one small model call per reply. |
| A promise is what the customer agreed to | The `promise_to_pay` procedure needs a customer turn after the last change, then checks the amount and date. |
| No offers to someone who is overdue | `selectOutreach` |

Two things rest on instructions, not code: tone, and not inventing other facts, such as opening hours. The eval checks both, but a pass is a sample, not a guarantee.

Nothing matches words the customer typed. The reply script is chosen by counting Devanagari and Latin code points.

## Connect a real system

Implement `LendingBackend` in `src/backend.ts` and pass it to `OutreachService` with a configured model provider and a clock. Keep money as integer paise, keep `startOutreach` atomic with one open conversation per customer, and call `startDueOutreach` from a scheduler. It is safe to call often.

## Limits

- Text only. There is no WhatsApp, SMS or voice adapter; the dashboard stands in for the customer's phone.
- Kuralle sessions are in memory. After a restart the transcript is restored, but details collected for an unconfirmed promise or enquiry are not, and neither is the position inside a turn that was failing. Use a durable [`SessionStore`](https://agents.kuralle.com/guides/sessions) for that.
- Messages in one conversation are answered in order inside one process. Several processes need a shared lock.
- One token opens the whole API. A production desk needs user accounts, and the reviewer's name should come from them.
- Clearing a stop, a wrong number or a dispute is a person's job in your own system. There is no screen for it.
- Year of birth plus four digits is a demo identity check, not a recommendation.
