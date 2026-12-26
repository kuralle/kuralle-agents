---
title: Systems API
description: The endpoints your loan system, CRM and message gateway provide to the apps.
type: reference
---

# Systems API

The apps call these paths under `SYSTEMS_API_URL` with `Authorization: Bearer <SYSTEMS_API_TOKEN>`. Amounts are whole rupees. Dates are `YYYY-MM-DD` in the customer's time zone.

Every `POST` carries an `Idempotency-Key` header. Requests time out after 8 seconds and are tried three times after a `5xx` or a network failure. Responses that do not match the shapes below are treated as failures.

## All apps

| Request | Body | Response |
|---|---|---|
| `GET /customers/:id` | | `customerId`, `firstName`, `preferredLanguage`, `timeZone`, `stopAutomatedMessages`, `pausedUntil` or null, `preferredHours` `{from, to}` or null |
| `POST /customers/:id/contact-preferences` | Any of `stopAutomatedMessages`, `pausedUntil`, `preferredHours` | The updated customer |
| `POST /messages` | `customerId`, `text`, `footer` | `messageId` |
| `POST /handoffs` | `customerId`, `reason`, `summary`, `recentMessages` | `handoffId` |

`preferredLanguage` is free text for the model, such as `Hinglish (Hindi in Latin script)`.

## Pre-due and post-due

| Request | Body | Response |
|---|---|---|
| `GET /customers/:id/loan` | | The loan, described below |
| `GET /loans/:id/payments/:reference` | | `status` (`received`, `processing`, `not_found`), `amount` or null, `receivedOn` or null |
| `POST /loans/:id/payment-links` | `amount` | `url`, `amount`, `expiresOn` |
| `POST /loans/:id/promises` | `amount`, `date` | A decision |
| `POST /loans/:id/due-day-changes` | `day` | A decision |
| `POST /loans/:id/disputes` | `category`, `details` | `reference`, `replyBy` |
| `POST /loans/:id/hardship-reviews` | `situation`, `affordableAmount` or null | `reference`, `replyBy`. A second request updates the open review |

A decision is `{"outcome":"accepted","reference":"..."}` or `{"outcome":"rejected","reason":"..."}`.

### The loan

| Field | Meaning |
|---|---|
| `loanId`, `product` | |
| `instalment` | The monthly instalment |
| `amountDue` | Everything owed now, charges included. Zero when nothing is due |
| `charges` | List of `{name, amount}` |
| `dueDate`, `daysPastDue` | |
| `autopay` | `active` or `inactive` |
| `promiseRules` | `{smallestAmount, latestDate}` |
| `dueDayOptions` | Days of the month a customer may choose |
| `approvedConsequences` | The only statements the agent may make about a missed payment |

## Sales

| Request | Body | Response |
|---|---|---|
| `GET /leads/:id` | | `leadId`, `interest`, `source`, `marketingConsent`, `stage` (`new`, `qualified`, `application_sent`, `applied`, `not_interested`) |
| `GET /loan-products` | | List of `productId`, `name`, `suitedTo`, `minimumAmount`, `maximumAmount`, `annualRatePercent` `{from, to}`, `tenureMonths` `{from, to}`, `processingFee`, `documents` |
| `GET /loan-products/:id/amount-for-instalment?monthlyInstalment=&tenureMonths=` | | `amount` or null, `indicativeAnnualRatePercent`, `explanation` |
| `POST /leads/:id/eligibility-checks` | `productId`, `amount`, `tenureMonths`, `monthlyIncome`, `employment` | `result` (`likely`, `needs_review`, `unlikely`), `explanation`, `indicativeMonthlyInstalment`, `indicativeTotalRepayment`, `indicativeAnnualRatePercent`, the last three or null |
| `GET /advisor-slots` | | List of `slotId`, `date`, `time` |
| `POST /leads/:id/advisor-calls` | `slotId` | `{"outcome":"booked","reference","date","time"}` or `{"outcome":"unavailable","reason"}` |
| `POST /leads/:id/application-links` | `productId` | `url`, `expiresOn` |
| `POST /leads/:id/stage` | `stage`, `reason` | The updated lead |

A lead is also a customer, so `GET /customers/:id` must know its id.
