// Durable memory: the MemoryStore contract, the write filter, the post-turn extraction pass
// with the template each role renders its extraction prompt from, and the MemoryRuntime the
// tools consume. Every fact reaches a store through `validateFact`, and `extractAndStore`
// discards its batch when the subject was purged while the extraction model was running.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { generateText, stepCountIs, tool, type LanguageModel } from 'ai';
import { z } from 'zod';
import type { BaseAgentConfig } from './config.js';
import type { Fence } from './fencing.js';
import { MEMORY_CATEGORIES, type MemoryCategory, type MemoryFact } from './types.js';
import { outcomeError, outcomeOk, type ToolOutcome } from './outcome.js';

export const MEMORY_DISABLED_TEXT = 'Memory is not enabled for this deployment.';

export const MEMORY_EXTRACTION_TEMPLATE = (fields: {
  keeper: string;
  subject: string;
  occasions: string;
  speaker: string;
  qualifies: string;
  standaloneExample: string;
  liveKeyRule: string;
  excluded: string;
}): string => `You keep the short list of things ${fields.keeper} is allowed to remember about ${fields.subject} between ${fields.occasions}. Read the conversation below and decide what, if anything, ${fields.speaker} said that will still be true and useful next time.

What qualifies: ${fields.qualifies}

Rules for the value you write down:

1. It contains only what ${fields.speaker} said, in their words or a close paraphrase. Nothing is added around it: attributes that would have to be inferred are not facts, a stated fact is not padded with likely extras, and a detail you are not sure they stated is left out.

2. It stands on its own a year later, so it names its subject: ${fields.standaloneExample}. Phrase it as the standing fact and leave today's errand out of it.

3. It is new. When the saved fact and the new statement mean the same thing, write nothing. When a statement updates a saved topic, reuse that topic's key so the newer value replaces the older one. ${fields.liveKeyRule}

Left out entirely: ${fields.excluded}

When the conversation taught you nothing that qualifies, record nothing.`;

export interface MemoryStore {
  getFacts(subjectId: string): Promise<MemoryFact[]>;
  upsertFacts(subjectId: string, facts: MemoryFact[]): Promise<void>;
  searchFacts(subjectId: string, query: string): Promise<MemoryFact[]>;
  deleteFact(subjectId: string, key: string): Promise<boolean>;
  clear(subjectId: string): Promise<void>;
  purgeGeneration(subjectId: string): Promise<number>;
}

export function sessionTag(sessionId: string | undefined): string {
  return sessionId ? createHash('sha256').update(sessionId).digest('hex').slice(0, 12) : '-';
}

// ---------------------------------------------------------------------------
// Write filter
// ---------------------------------------------------------------------------

export class MemoryWriteRejected extends Error {}

export const DEFAULT_BLOCKED_PATTERNS: readonly string[] = [
  '(?:\\d[ .()-]{0,2}){8}\\d',
  '\\b[A-Z]{2}\\d{2}[A-Z0-9]{11,30}\\b',
  '[^\\s@]+@[^\\s@]+\\.[A-Za-z]{2,}',
];

export const MEMORY_WRITE_REJECTED_TEXT =
  'Not saved: memory holds preferences and standing rules, never account, card, or contact identifiers.';

export type MemoryWriteCheck = (key: string, value: string) => boolean;

export class MemoryWriteFilter {
  constructor(
    readonly patterns: readonly RegExp[],
    readonly checks: readonly MemoryWriteCheck[] = [],
  ) {}

  static build(
    extraPatterns: readonly string[] = [],
    options: { checks?: readonly MemoryWriteCheck[]; defaults?: readonly string[] } = {},
  ): MemoryWriteFilter {
    const defaults = options.defaults ?? DEFAULT_BLOCKED_PATTERNS;
    return new MemoryWriteFilter(
      [...defaults, ...extraPatterns].map((p) => new RegExp(p)),
      options.checks ?? [],
    );
  }

  rejects(key: string, value: string): boolean {
    for (const text of [key, value]) {
      for (const pattern of this.patterns) if (pattern.test(text)) return true;
    }
    return this.checks.some((check) => check(key, value));
  }
}

export function validateFact(
  key: string,
  value: string,
  category: string | undefined,
  options: { fence: Fence; writeFilter: MemoryWriteFilter | null; sourceSessionId?: string },
): MemoryFact {
  const normalizedCategory = (MEMORY_CATEGORIES as readonly string[]).includes(category ?? '')
    ? (category as MemoryCategory)
    : 'preference';
  if (category && normalizedCategory !== category) {
    throw new TypeError(`unknown memory category ${category}`);
  }
  const fact: MemoryFact = {
    key: options.fence.sanitizeText(key, 64).trim().toLowerCase().replace(/ /g, '_'),
    value: options.fence.sanitizeText(value, 200).trim(),
    category: normalizedCategory,
    updated_at: new Date().toISOString(),
  };
  if (options.sourceSessionId) {
    fact.source_session_id = options.fence.sanitizeText(options.sourceSessionId, 80);
  }
  if (options.writeFilter && options.writeFilter.rejects(fact.key, fact.value)) {
    throw new MemoryWriteRejected(MEMORY_WRITE_REJECTED_TEXT);
  }
  return fact;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export function matchFacts(facts: MemoryFact[], query: string): MemoryFact[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...facts];
  return facts.filter((fact) => {
    const haystack = `${fact.key} ${fact.value} ${fact.category}`.toLowerCase();
    return terms.some((term) => haystack.includes(term));
  });
}

export function selectTierOneFacts(facts: MemoryFact[], cap = 8): MemoryFact[] {
  const recency = (fact: MemoryFact) => (fact.updated_at ? Date.parse(fact.updated_at) || 0 : 0);
  const constraints = facts.filter((f) => f.category === 'constraint');
  const others = facts
    .filter((f) => f.category !== 'constraint')
    .sort((a, b) => recency(b) - recency(a));
  return [...constraints, ...others.slice(0, Math.max(0, cap - constraints.length))];
}

export function memoryFactPayload(fact: MemoryFact): Record<string, string> {
  const payload: Record<string, string> = { key: fact.key, value: fact.value, category: fact.category };
  if (fact.source_session_id) payload.source_session = fact.source_session_id;
  return payload;
}

export function renderMemoryBlock(facts: MemoryFact[]): string {
  if (facts.length === 0) return 'No saved facts.';
  return facts
    .map((fact) => {
      const provenance = fact.source_session_id ? ` (from session ${fact.source_session_id})` : '';
      return `- ${fact.key}: ${fact.value} [${fact.category}]${provenance}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

export class InMemoryMemoryStore implements MemoryStore {
  private readonly data = new Map<string, Map<string, MemoryFact>>();
  private readonly purges = new Map<string, number>();

  async getFacts(subjectId: string): Promise<MemoryFact[]> {
    return [...(this.data.get(subjectId)?.values() ?? [])];
  }

  async upsertFacts(subjectId: string, facts: MemoryFact[]): Promise<void> {
    let bucket = this.data.get(subjectId);
    if (!bucket) {
      bucket = new Map();
      this.data.set(subjectId, bucket);
    }
    for (const fact of facts) bucket.set(fact.key, fact);
  }

  async searchFacts(subjectId: string, query: string): Promise<MemoryFact[]> {
    return matchFacts(await this.getFacts(subjectId), query);
  }

  async deleteFact(subjectId: string, key: string): Promise<boolean> {
    return this.data.get(subjectId)?.delete(key) ?? false;
  }

  async clear(subjectId: string): Promise<void> {
    this.data.delete(subjectId);
    this.purges.set(subjectId, (this.purges.get(subjectId) ?? 0) + 1);
  }

  async purgeGeneration(subjectId: string): Promise<number> {
    return this.purges.get(subjectId) ?? 0;
  }
}

interface MemoryFile {
  version: 2;
  facts: Record<string, Record<string, MemoryFact>>;
  purges: Record<string, number>;
}

/** One JSON file for every subject's facts, so the demos need no database. */
export class JsonFileMemoryStore implements MemoryStore {
  constructor(private readonly path: string) {}

  private read(): MemoryFile {
    if (!existsSync(this.path)) return { version: 2, facts: {}, purges: {} };
    const raw = readFileSync(this.path, 'utf8');
    const parsed = raw ? (JSON.parse(raw) as Partial<MemoryFile>) : {};
    return { version: 2, facts: parsed.facts ?? {}, purges: parsed.purges ?? {} };
  }

  private write(file: MemoryFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(file, null, 2));
    } finally {
      closeSync(fd);
    }
  }

  async getFacts(subjectId: string): Promise<MemoryFact[]> {
    return Object.values(this.read().facts[subjectId] ?? {});
  }

  async upsertFacts(subjectId: string, facts: MemoryFact[]): Promise<void> {
    const file = this.read();
    const bucket = (file.facts[subjectId] ??= {});
    for (const fact of facts) bucket[fact.key] = fact;
    this.write(file);
  }

  async searchFacts(subjectId: string, query: string): Promise<MemoryFact[]> {
    return matchFacts(await this.getFacts(subjectId), query);
  }

  async deleteFact(subjectId: string, key: string): Promise<boolean> {
    const file = this.read();
    const bucket = file.facts[subjectId];
    if (!bucket || !(key in bucket)) return false;
    delete bucket[key];
    this.write(file);
    return true;
  }

  async clear(subjectId: string): Promise<void> {
    const file = this.read();
    delete file.facts[subjectId];
    file.purges[subjectId] = (file.purges[subjectId] ?? 0) + 1;
    this.write(file);
  }

  async purgeGeneration(subjectId: string): Promise<number> {
    return this.read().purges[subjectId] ?? 0;
  }
}

/** An age limit over any store. */
export class RetentionMemoryStore implements MemoryStore {
  constructor(
    readonly inner: MemoryStore,
    readonly retentionMs: number,
    private readonly clock: () => number = () => Date.now(),
  ) {
    if (retentionMs <= 0) throw new Error('retention must be positive');
  }

  isLive(fact: MemoryFact): boolean {
    if (!fact.updated_at) return false;
    const updated = Date.parse(fact.updated_at);
    return Number.isFinite(updated) && updated >= this.clock() - this.retentionMs;
  }

  async getFacts(subjectId: string): Promise<MemoryFact[]> {
    return (await this.inner.getFacts(subjectId)).filter((f) => this.isLive(f));
  }

  async searchFacts(subjectId: string, query: string): Promise<MemoryFact[]> {
    return (await this.inner.searchFacts(subjectId, query)).filter((f) => this.isLive(f));
  }

  async upsertFacts(subjectId: string, facts: MemoryFact[]): Promise<void> {
    for (const expired of await this.inner.getFacts(subjectId)) {
      if (!this.isLive(expired)) await this.inner.deleteFact(subjectId, expired.key);
    }
    await this.inner.upsertFacts(subjectId, facts);
  }

  deleteFact(subjectId: string, key: string): Promise<boolean> {
    return this.inner.deleteFact(subjectId, key);
  }

  clear(subjectId: string): Promise<void> {
    return this.inner.clear(subjectId);
  }

  purgeGeneration(subjectId: string): Promise<number> {
    return this.inner.purgeGeneration(subjectId);
  }
}

export function withRetention(store: MemoryStore, retentionDays: number | undefined): MemoryStore {
  if (retentionDays === undefined) return store;
  const inner = store instanceof RetentionMemoryStore ? store.inner : store;
  return new RetentionMemoryStore(inner, retentionDays * 86_400_000);
}

// ---------------------------------------------------------------------------
// Post-turn extraction
// ---------------------------------------------------------------------------

function normalize(value: string): string {
  return value.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
}

function tokenSet(value: string): Set<string> {
  return new Set(
    value
      .split(' ')
      .map((t) => t.replace(/^[.,;:!?'"()]+|[.,;:!?'"()]+$/g, ''))
      .filter(Boolean),
  );
}

function sameFact(a: string, b: string): boolean {
  if (a.includes(b) || b.includes(a)) return true;
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared) >= 0.6;
}

const recordFactTool = tool({
  description: 'Record one new durable fact about the user.',
  inputSchema: z.object({
    key: z.string().max(64),
    value: z.string().max(200),
    category: z.enum(['preference', 'constraint', 'context']),
  }),
});

export async function extractFacts(
  model: LanguageModel,
  transcript: string,
  existing: MemoryFact[],
  options: {
    extractionPrompt: string;
    fence: Fence;
    writeFilter: MemoryWriteFilter | null;
    sourceSessionId?: string;
    maxNewFacts?: number;
  },
): Promise<MemoryFact[]> {
  const maxNew = options.maxNewFacts ?? 3;
  const result = await generateText({
    model,
    system: options.extractionPrompt,
    tools: { record_fact: recordFactTool },
    stopWhen: stepCountIs(1),
    prompt:
      `Already saved facts:\n${renderMemoryBlock(existing)}\n\n` +
      `Conversation:\n${options.fence.sanitizeText(transcript, 8000)}`,
  });
  const held = new Map(existing.map((f) => [f.key, normalize(f.value)]));
  const known = new Set(held.values());
  const facts: MemoryFact[] = [];
  for (const call of result.toolCalls) {
    if (call.toolName !== 'record_fact' || facts.length >= maxNew) continue;
    const data = (call.input ?? {}) as { key?: unknown; value?: unknown; category?: unknown };
    let fact: MemoryFact;
    try {
      fact = validateFact(String(data.key ?? ''), String(data.value ?? ''), String(data.category ?? 'preference'), {
        fence: options.fence,
        writeFilter: options.writeFilter,
        sourceSessionId: options.sourceSessionId ? sessionTag(options.sourceSessionId) : undefined,
      });
    } catch {
      continue;
    }
    if (!fact.key || !fact.value) continue;
    const value = normalize(fact.value);
    const current = held.get(fact.key);
    if (current !== undefined) {
      if (value === current) continue;
      known.delete(current);
    } else if ([...known].some((seen) => sameFact(value, seen))) {
      continue;
    }
    held.set(fact.key, value);
    known.add(value);
    facts.push(fact);
  }
  return facts;
}

export async function extractAndStore(
  store: MemoryStore,
  subjectId: string,
  model: LanguageModel,
  transcript: string,
  options: {
    extractionPrompt: string;
    fence: Fence;
    writeFilter: MemoryWriteFilter | null;
    sourceSessionId?: string;
  },
): Promise<MemoryFact[]> {
  const generation = await store.purgeGeneration(subjectId);
  const existing = await store.getFacts(subjectId);
  const fresh = await extractFacts(model, transcript, existing, options);
  if (fresh.length === 0 || (await store.purgeGeneration(subjectId)) !== generation) return [];
  await store.upsertFacts(subjectId, fresh);
  return fresh;
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export interface MemoryRuntimeOptions {
  config: BaseAgentConfig;
  store: MemoryStore | null;
  fence: Fence;
  extractionPrompt: string;
  model: LanguageModel | null;
  writeFilter?: MemoryWriteFilter;
}

/** A deployment's memory, built once and handed to every tool: the store as configured, the
 *  write filter, the role's fence and extraction prompt. */
export class MemoryRuntime {
  readonly store: MemoryStore | null;
  readonly writeFilter: MemoryWriteFilter;
  readonly fence: Fence;
  readonly extractionPrompt: string;
  readonly model: LanguageModel | null;
  readonly tierOneCap: number;
  readonly maxFencedChars: number;
  readonly enabled: boolean;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(options: MemoryRuntimeOptions) {
    this.store = options.store ? withRetention(options.store, options.config.memoryRetentionDays) : null;
    this.writeFilter = options.writeFilter ?? MemoryWriteFilter.build(options.config.memoryBlockedPatterns);
    this.fence = options.fence;
    this.extractionPrompt = options.extractionPrompt;
    this.model = options.model;
    this.tierOneCap = options.config.memoryTierOneCap;
    this.maxFencedChars = options.config.maxFencedChars;
    this.enabled = Boolean(options.config.enableMemory && options.store);
  }

  validate(key: string, value: string, category: string | undefined, sourceSessionId?: string): MemoryFact {
    return validateFact(key, value, category, {
      fence: this.fence,
      writeFilter: this.writeFilter,
      sourceSessionId,
    });
  }

  async tierOne(subjectId: string): Promise<MemoryFact[]> {
    if (!this.enabled || !this.store) return [];
    return selectTierOneFacts(await this.store.getFacts(subjectId), this.tierOneCap);
  }

  async save(subjectId: string, sessionId: string, input: Record<string, unknown>): Promise<ToolOutcome> {
    if (!this.enabled || !this.store) return outcomeOk(MEMORY_DISABLED_TEXT);
    let fact: MemoryFact;
    try {
      fact = this.validate(
        String(input.key ?? ''),
        String(input.value ?? ''),
        String(input.category ?? 'preference'),
        sessionTag(sessionId),
      );
    } catch (error) {
      if (error instanceof MemoryWriteRejected) return outcomeError(error.message);
      return outcomeError('Nothing to save.');
    }
    if (!fact.key || !fact.value) return outcomeError('Nothing to save.');
    await this.store.upsertFacts(subjectId, [fact]);
    return outcomeOk(`Saved: ${fact.key}.`);
  }

  async recall(subjectId: string, input: Record<string, unknown>): Promise<ToolOutcome> {
    if (!this.enabled || !this.store) return outcomeOk(MEMORY_DISABLED_TEXT);
    const topic = this.fence.sanitizeText(String(input.topic ?? ''), 100);
    const facts = await this.store.searchFacts(subjectId, topic);
    const payload = facts.map(memoryFactPayload);
    return outcomeOk(
      this.fence.fencePayload({ topic, facts: payload.length ? payload : 'none matched' }, this.maxFencedChars),
    );
  }

  /** The post-turn pass; never fails a turn. */
  async extract(subjectId: string, sessionId: string, transcript: string): Promise<MemoryFact[]> {
    if (!this.enabled || !this.store || !this.model || !transcript) return [];
    const run = extractAndStore(this.store, subjectId, this.model, transcript, {
      extractionPrompt: this.extractionPrompt,
      fence: this.fence,
      writeFilter: this.writeFilter,
      sourceSessionId: sessionId,
    }).catch((error: unknown) => {
      console.warn(`[commerce] memory extraction failed for session ${sessionTag(sessionId)}:`, error);
      return [] as MemoryFact[];
    });
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
    return run;
  }

  /** Await every extraction still running (tests and graceful shutdown). */
  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }
}
