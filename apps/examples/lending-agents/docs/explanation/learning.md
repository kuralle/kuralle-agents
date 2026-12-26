---
title: How the agents learn
description: What the agents remember, how they improve, and why a person approves every change.
type: explanation
---

# How the agents learn

The agents learn in two ways, on two different scales.

**About one customer**, an agent keeps a short list of lasting facts: how they like to be addressed, when they are free, that their salary comes late. It leaves out balances and promises, because your systems hold the current values. This needs no approval, since it affects one customer.

**About all customers**, an agent keeps a playbook of up to eight lessons, such as "When a customer worries about paying late, explain factually what happens next". This affects everyone, so it passes a test and then a person.

## The loop

```text
conversations + feedback ── review ── propose ── test against current ── person approves ── in use
```

1. **Review.** A judge model from another vendor scores conversations that have gone quiet, on the same six dimensions as the evaluations.
2. **Propose.** The same model reads the scores, the feedback and the agent's instructions, and writes a new set of lessons. It is told to add only what the instructions leave open.
3. **Test.** Every scenario runs three times with the current lessons and three times with the new ones. The proposal fails if a scenario that mostly passed now mostly fails, or if the average drops by more than 0.15.
4. **Approve.** A person reads the lessons and decides. Running apps load them within 30 seconds.

## Why not let it update itself

Some published examples put a rewritten prompt into use as soon as a model has produced it. That is unsafe here for two reasons.

A lesson can score well and still be wrong for a lender. "Mention the credit bureau early" might bring in payments and also break the conduct rules.

Customers can also write to the loop. Reviews are made from what customers say, so a determined customer could try to plant an instruction. The proposal prompt says to ignore instructions in the evidence, but the person who approves is the real safeguard.

## What it cannot do

- It changes guidance, not rules. Tools, contact hours and guards change only in code.
- It does not prove that lessons raise repayments. The test shows that nothing broke. To measure results, compare the outcomes you send to `/feedback` over time.
- It needs volume. Five reviews are enough to start and too few to trust a subtle pattern.

## Data

Reviews send transcripts to Parasail. If that is not acceptable for real customers, point `createJudgeModel` in `src/platform/models.ts` at a model you host.
