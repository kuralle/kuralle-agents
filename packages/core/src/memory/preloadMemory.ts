import type { Session } from '../types/index.js';
import type { ExtractedValue, ExtractedValueStore } from './extract/store.js';
import { flattenExtractedValue } from './extract/flattenExtractedValue.js';
import { FACTS_EXTRACTOR_SLUG } from './extract/builtin/factsExtractor.js';
import { lexicalScore } from './lexicalScore.js';

/**
 * Token estimation function. Matches the estimator used in ContextManager.ts:
 * Math.ceil(text.length / 4).
 */
function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

interface MemoryEntry {
  text: string;
  date: string;
}

/** Facts are whole sentences, so they are shown without the `facts:` field name. */
function memoryEntries(row: ExtractedValue): MemoryEntry[] {
  const facts =
    row.slug === FACTS_EXTRACTOR_SLUG ? (row.value as { facts?: unknown } | null)?.facts : undefined;
  const date = (row.updatedAt ? new Date(row.updatedAt) : new Date()).toISOString().split('T')[0]!;
  return flattenExtractedValue(facts ?? row.value).map((text) => ({ text, date }));
}

/**
 * Preloads relevant extracted values into the system prompt before each LLM call.
 *
 * This is NOT a tool the LLM calls. It is a Runtime-level middleware that:
 * 1. Takes the user's latest message as a search query
 * 2. Loads the user's cross-session values for `slugs` from `ExtractedValueStore`
 * 3. Formats matching entries as a markdown section
 * 4. Truncates the output to fit within the allocated token budget
 *
 * The maxTokens parameter is mandatory. If the formatted output exceeds
 * maxTokens, memories are dropped in lowest-relevance-first order until
 * the output fits.
 */
export async function preloadMemoryContext(
  store: ExtractedValueStore,
  session: Session,
  userInput: string,
  maxTokens: number,
  slugs: readonly string[] = [FACTS_EXTRACTOR_SLUG],
): Promise<string | null> {
  const { userId } = session;
  if (!userId) return null;
  if (maxTokens <= 0) return null;

  const rows = await Promise.all(slugs.map((slug) => store.load('user', userId, slug)));
  const entries = rows.flatMap((row) => (row ? memoryEntries(row) : []));
  if (entries.length === 0) return null;

  const limit = 10;

  const scored = entries.map((entry) => ({
    ...entry,
    score: lexicalScore(userInput, entry.text),
  }));
  const relevant = scored.filter((entry) => entry.score > 0);
  // Entries are few and curated: when nothing matches lexically, return them
  // all (up to limit) — continuity beats false-negative emptiness.
  const selected = (relevant.length > 0 ? relevant.sort((a, b) => b.score - a.score) : scored).slice(
    0,
    limit,
  );

  const headerLines = [
    '## Context from Past Conversations',
    '',
    'The following is from previous conversations with this user.',
    'Use this context to provide continuity and avoid asking for information the user has already provided.',
    '',
  ];
  const header = headerLines.join('\n');
  let estimatedTokens = estimateTokenCount(header);

  const includedLines: string[] = [];

  for (const entry of selected) {
    const line = `[${entry.date}] memory: ${entry.text}`;
    const lineTokens = estimateTokenCount(line);

    if (estimatedTokens + lineTokens > maxTokens) {
      break;
    }

    includedLines.push(line);
    estimatedTokens += lineTokens;
  }

  if (includedLines.length === 0) return null;

  return header + includedLines.join('\n');
}
