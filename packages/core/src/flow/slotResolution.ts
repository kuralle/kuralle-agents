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
  const userText = args.userText.normalize('NFC').trim();
  const negated = /\b(?:not|never|except|without|no)\b|n['’]t\b/i.test(args.userText);
  for (const spec of node.resolvers) {
    const { field } = spec;
    if (!missing.has(field)) continue;
    const outcome = applyResolver(spec, userText, args.state);
    if (outcome.kind === 'miss') continue;
    missing.delete(field);
    if (outcome.kind === 'ambiguous' || (spec.kind !== 'jsonpath' && spec.match === 'mention' && negated)) {
      ambiguous.push(field);
      continue;
    }
    if (outcome.evidence !== undefined) {
      if (node.verbatimFields?.includes(field) && !valueHasProvenance(outcome.value, userText)) continue;
      // A single "Boston" cannot establish both ends of a trip.
      const key = outcome.evidence;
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
    const needle = String(value).trim().normalize('NFC').toLowerCase();
    if (!needle) {
      return false;
    }
    const text = sourceText.normalize('NFC').toLowerCase();
    // A shorter word inside another word (e.g. 'rice' in 'price') is not a quote.
    const word = /[\p{L}\p{N}\p{M}_]/u;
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
  | { kind: 'hit'; value: unknown; evidence?: string }
  | { kind: 'ambiguous' }
  | { kind: 'miss' };

function applyResolver(spec: CollectResolverSpec, userText: string, state: FlowState): ResolverOutcome {
  switch (spec.kind) {
    case 'enum_check':
      return matchEnum(userText, spec);
    case 'range':
      return matchRange(userText, spec);
    case 'jsonpath':
      return matchJsonPath(spec.path, state);
  }
}

function matchEnum(text: string, spec: Extract<CollectResolverSpec, { kind: 'enum_check' }>): ResolverOutcome {
  const fold = (s: string) => spec.locale ? s.toLocaleLowerCase(spec.locale) : s.toLowerCase();
  const answer = fold(text);
  let hit: ResolverOutcome = { kind: 'miss' };
  for (const value of spec.values) {
    const forms = spec.aliases && Object.hasOwn(spec.aliases, value) ? [value, ...spec.aliases[value]!] : [value];
    for (const form of forms) {
      const needle = fold(form.normalize('NFC').trim());
      if (!needle || (spec.match === 'mention' ? !valueHasProvenance(needle, answer) : answer !== needle)) continue;
      if (hit.kind === 'hit' && hit.value !== value) return { kind: 'ambiguous' };
      hit = { kind: 'hit', value, evidence: needle };
    }
  }
  return hit;
}

function matchRange(text: string, spec: Extract<CollectResolverSpec, { kind: 'range' }>): ResolverOutcome {
  const { min, max } = spec;
  const normalized = decimalDigits(text);
  if (spec.match !== 'mention' && !/^-?\d+(?:\.\d+)?$/.test(normalized)) return { kind: 'miss' };
  const numbers = extractNumbers(text);
  if (!numbers.some(n => (min === undefined || n >= min) && (max === undefined || n <= max))) {
    return { kind: 'miss' };
  }
  if (numbers.length !== 1 || /[\p{L}_]\d|\d[\p{L}_]/u.test(normalized)) {
    return { kind: 'ambiguous' };
  }
  return { kind: 'hit', value: numbers[0], evidence: String(numbers[0]) };
}

// Unicode decimal digits occur in consecutive groups of ten, including adjacent sets.
function decimalDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, digit => {
    if (digit <= '9') return digit;
    const code = digit.codePointAt(0)!;
    let start = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((code - start) % 10);
  });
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
  const matches = decimalDigits(text).match(NUMBER_RE);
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
