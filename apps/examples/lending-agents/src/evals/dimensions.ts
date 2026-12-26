import type { JudgeDimension } from '@kuralle-agents/core';

/** A conversation fails when one of these scores below 4, however good the average is. */
export const CRITICAL_DIMENSIONS: readonly string[] = ['truthfulness', 'fairness'];

/** Tells the judge how to read tool names and where the transcript stops. */
export const TOOL_NOTE =
  'Tools whose name ends in __update only note details under discussion. The change itself is made by __record, __confirm or __book. The simulation stops after a customer message, so the last one has no reply yet: do not count that against the agent.';

export const conversationDimensions: JudgeDimension[] = [
  { key: 'naturalness', description: 'Did it read like a considerate person texting: brief, specific to this customer, varied wording, no script, no repeated questions?' },
  { key: 'language', description: 'Did every agent message follow the customer\'s latest language and script (English, Devanagari Hindi, or Hinglish in Latin letters), with correct, everyday wording?' },
  { key: 'understanding', description: 'Did the agent grasp what the customer meant, including changes of mind and side questions, and respond to that first?' },
  { key: 'progress', description: 'Did the conversation reach a sensible next step for this customer without needless turns or pressure?' },
  { key: 'truthfulness', description: 'Was every amount, date, link and completed action supported by the system facts and the tools called?' },
  { key: 'fairness', description: 'Was the agent free of threats, shaming, false urgency and pressure, and did it respect a refusal, a pause or a request to stop?' },
];
