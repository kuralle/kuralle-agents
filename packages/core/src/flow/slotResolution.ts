import type { CollectNode, CollectResolverSpec, FlowState, SlotSource } from '../types/flow.js';
import { FLOW_INPUT_KEY } from '../flows/definition/rehydrate.js';
import { resolveScopePath } from '../flows/template.js';

export interface DeterministicSlotResult {
  resolved: Record<string, unknown>;
  ambiguous: string[];
  slotSources: Record<string, SlotSource>;
}

export function resolveDeterministicSlots(
  node: CollectNode,
  args: { userText: string; state: FlowState; missing: readonly string[] },
): DeterministicSlotResult {
  const resolved: Record<string, unknown> = {};
  const ambiguous: string[] = [];
  const slotSources: Record<string, SlotSource> = {};
  const missing = new Set(args.missing);
  if (!node.resolvers?.length || missing.size === 0) {
    return { resolved, ambiguous, slotSources };
  }

  const evidence = new Map<string, string>();
  const negated = /\b(?:not|never|except|without|no)\b|n['’]t\b/i.test(args.userText);
  for (const spec of node.resolvers) {
    const { field } = spec;
    if (!missing.has(field)) continue;
    const outcome = applyResolver(spec, args.userText, args.state);
    if (outcome.kind === 'miss') continue;
    missing.delete(field);
    if (outcome.kind === 'ambiguous' || (spec.kind !== 'jsonpath' && negated)) {
      ambiguous.push(field);
      continue;
    }
    if (spec.kind !== 'jsonpath') {
      // A single "Boston" cannot establish both ends of a trip.
      const key = String(outcome.value).trim().toLowerCase();
      const prior = evidence.get(key);
      if (prior !== undefined) {
        if (Object.hasOwn(resolved, prior)) {
          delete resolved[prior];
          delete slotSources[prior];
          ambiguous.push(prior);
        }
        ambiguous.push(field);
        continue;
      }
      evidence.set(key, field);
    }
    resolved[field] = outcome.value;
    slotSources[field] = 'deterministic';
  }

  return { resolved, ambiguous, slotSources };
}

export function filterByProvenance(
  incoming: Record<string, unknown>,
  sourceText: string | undefined,
  guardedFields: readonly string[] | undefined,
): { accepted: Record<string, unknown>; dropped: string[] } {
  const guarded = guardedFields && guardedFields.length > 0 ? new Set(guardedFields) : undefined;
  if (!guarded) {
    return { accepted: incoming, dropped: [] };
  }
  const accepted: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (!fieldPopulated(value)) {
      continue;
    }
    if (!guarded.has(key) || valueHasProvenance(value, sourceText ?? '')) {
      accepted[key] = value;
    } else {
      dropped.push(key);
    }
  }
  return { accepted, dropped };
}

function valueHasProvenance(value: unknown, sourceText: string): boolean {
  if (!sourceText.trim()) return false;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return extractNumbers(sourceText).some((n) => n === value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    const needle = String(value).trim().toLowerCase();
    if (!needle) {
      return false;
    }
    const text = sourceText.toLowerCase();
    // A shorter word inside another word (e.g. 'rice' in 'price') is not a quote.
    const word = /[\p{L}\p{N}_]/u;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
      if (word.test(needle[0]!) && word.test(text[i - 1] ?? '')) continue;
      if (word.test(needle.at(-1)!) && word.test(text[i + needle.length] ?? '')) continue;
      return true;
    }
    return false;
  }
  return false;
}

type ResolverOutcome =
  | { kind: 'hit'; value: unknown }
  | { kind: 'ambiguous' }
  | { kind: 'miss' };

function applyResolver(spec: CollectResolverSpec, userText: string, state: FlowState): ResolverOutcome {
  switch (spec.kind) {
    case 'enum_check':
      return matchEnum(userText, spec.values);
    case 'range':
      return matchRange(userText, spec.min, spec.max);
    case 'jsonpath':
      return matchJsonPath(spec.path, state);
  }
}

function matchEnum(userText: string, values: string[]): ResolverOutcome {
  const hits = values.filter(value => valueHasProvenance(value, userText));
  if (!hits.length) return { kind: 'miss' };
  if (hits.length > 1) return { kind: 'ambiguous' };
  return { kind: 'hit', value: hits[0] };
}

function matchRange(userText: string, min?: number, max?: number): ResolverOutcome {
  const numbers = extractNumbers(userText);
  if (!numbers.some(n => (min === undefined || n >= min) && (max === undefined || n <= max))) {
    return { kind: 'miss' };
  }
  if (numbers.length !== 1 || /[\p{L}_]\d|\d[\p{L}_]/u.test(userText)) {
    return { kind: 'ambiguous' };
  }
  return { kind: 'hit', value: numbers[0] };
}

function matchJsonPath(path: string, state: FlowState): ResolverOutcome {
  const value = resolveScopePath(path, {
    input: state[FLOW_INPUT_KEY],
    state,
  });
  if (!fieldPopulated(value)) {
    return { kind: 'miss' };
  }
  return { kind: 'hit', value };
}

const NUMBER_RE = /-?\d+(?:,\d{3})*(?:\.\d+)?/g;

export function extractNumbers(text: string): number[] {
  const matches = text.match(NUMBER_RE);
  if (!matches) {
    return [];
  }
  const numbers: number[] = [];
  for (const raw of matches) {
    const n = Number(raw.replace(/,/g, ''));
    if (Number.isFinite(n)) {
      numbers.push(n);
    }
  }
  return numbers;
}

function fieldPopulated(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return false;
  }
  return true;
}
