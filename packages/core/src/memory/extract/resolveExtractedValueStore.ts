import { InMemoryExtractedValueStore } from './InMemoryExtractedValueStore.js';
import type { ExtractedValueStore } from './store.js';

/**
 * The configured store, or a new in-memory one that nothing else shares.
 *
 * Extracted values are facts about customers. A default outside this process, such as a directory
 * in the user's home, would mix the facts of every app and test run on the machine. Values that
 * must survive a restart need a store the application chose.
 */
export function resolveExtractedValueStore(configured?: ExtractedValueStore): ExtractedValueStore {
  return configured ?? new InMemoryExtractedValueStore();
}
