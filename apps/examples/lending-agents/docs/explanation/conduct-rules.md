---
title: Recovery conduct rules
description: How the design relates to RBI's directions on loan recovery, and what remains your responsibility.
type: explanation
---

# Recovery conduct rules

This page explains which parts of the design respond to RBI's rules on recovery. It is an engineering reading, not legal advice. Have your compliance team check it against the text that applies to you.

The source is [RBI/2026-27/230](https://www.rbi.org.in/scripts/NotificationUser.aspx?Id=13672&Mode=0), the Third Amendment Directions for NBFCs of 6 August 2026, which **take effect on 1 January 2027**. Banks and other lenders have their own directions.

## What the directions ask and what the code does

| Paragraph | The directions ask | What the project does |
|---|---|---|
| 100Y | Discuss dues only with the borrower or guarantor | The post-due agent says nothing about a loan until the person confirms who they are |
| 100Y | Contact only between 08:00 and 19:00, unless the borrower asks otherwise | The worker checks the local time just before sending |
| 100Y | Honour requests not to be contacted at a certain time | Preferred hours, pauses and stops are saved and checked |
| 100Y | Avoid contact at times such as a bereavement or a medical emergency | The agent pauses contact and leaves payment out of the reply |
| 100Z | No threats, abuse or excessive messages, and no false statements about the debt | A model checks each reply. Consequences come only from wording you approved. One started message per day |
| 100AA | Name the grievance officer in every recovery communication | Code attaches the footer to started messages and returns it with every reply |
| 100P | Keep a record and tell the borrower that it is kept | Every message is stored in full, and the footer says so |

The directions set no number for "excessive". One started message a day is our choice.

## What remains yours

- **Identity.** The agent accepts "yes, this is Vikram". Someone else holding the phone could say the same. If you need proof, verify the customer in your gateway.
- **The footer on replies.** The API returns it, and your gateway has to send it.
- **Retention.** The directions ask for six months from the call. The project never deletes records, and never archives them either.
- **Calls.** The directions also cover phone calls and visits, which this project does not make.
- **Sales contact.** The 09:00 to 19:00 window and the consent check follow a [secondary source](https://uservox.ai/blog/rbi-recovery-agent-guidelines-2026/). We have not confirmed them in an RBI text.
- **Pre-due contact.** These paragraphs address borrowers in default. The project applies the same limits earlier, as a precaution.
