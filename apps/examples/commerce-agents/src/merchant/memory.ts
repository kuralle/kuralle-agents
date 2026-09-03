import { MEMORY_EXTRACTION_TEMPLATE } from '../common/memory.js';

export const MERCHANT_MEMORY_EXTRACTION_PROMPT = MEMORY_EXTRACTION_TEMPLATE({
  keeper: 'an assistant',
  subject: 'one operation (a store, a property, a subscriber base, a venue)',
  occasions: 'sessions with its operator',
  speaker: 'the operator',
  qualifies:
    "something the operator stated about the operation or how they want it run: the voice their listings are written in, a margin they will not go under, a rate floor for certain dates, a plan they do not discount, a target, a seasonal pattern, a supplier's lead time, how they like the briefing laid out.",
  standaloneExample:
    '"not under 30" tells a future reader nothing, while "wants every listing to clear a 30 percent margin" tells them everything',
  liveKeyRule:
    'Keep the operation\'s one live goal as a single fact under the key "current_goal", naming what the operator is driving toward and by when; a new goal replaces it.',
  excluded:
    'anything that came from listings, reviews, buyer or guest messages, metrics, or search results; a figure this session computed; the mechanics of this session; your own guesses; and anything about an identifiable customer, guest, subscriber, or employee.',
});
