import { MEMORY_EXTRACTION_TEMPLATE } from '../common/memory.js';

export const SHOPPING_MEMORY_EXTRACTION_PROMPT = MEMORY_EXTRACTION_TEMPLATE({
  keeper: 'a store or service',
  subject: 'one customer',
  occasions: 'visits',
  speaker: 'the customer',
  qualifies:
    "a preference, a limit, or standing context the customer stated themselves: the seat or room they ask for, a size, a monthly ceiling for the household's lines, who usually travels with them, a material they avoid, a maker they keep coming back to.",
  standaloneExample:
    '"under 90 a month" tells a future reader nothing, while "wants the family\'s three lines to stay under 90 a month in total" tells them everything',
  liveKeyRule:
    'Keep the customer\'s one live undertaking (a trip, a room, an event) as a single fact under the key "current_project", naming the occasion, who it is for, and its budget; a new undertaking replaces it.',
  excluded:
    "anything that came from listings, results, or the store's own terms; the mechanics of this visit (what they searched for or put in the cart); your own guesses; and health, financial, or identity details, unless the customer asked in so many words for one to be kept.",
});
