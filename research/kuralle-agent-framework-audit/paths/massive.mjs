// bun --no-env-file massive.mjs /path/to/1.1/data
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDeterministicSlots } from '../../../packages/core/src/flow/slotResolution.ts';

const dir = process.argv[2];
const files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort();
if (files.length !== 52) throw Error('Expected every MASSIVE 1.1 locale');
const annotations = row => [...row.annot_utt.matchAll(/\[([^:\]]+?)\s*:\s*([^\]]+)\]/gu)]
  .map(m => [m[1].trim(), m[2].trim()]);
const counters = () => ({
  turns: 0, goldFields: 0, candidates: 0, positives: 0,
  answerCorrect: 0, answerWrong: 0, mentionCorrect: 0, mentionWrong: 0,
});
const totals = counters();
console.log(['locale', ...Object.keys(totals)].join(','));
for (const file of files) {
  const rows = readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const locale = rows[0].locale;
  const vocabulary = new Map();
  const intents = new Map();
  for (const row of rows) {
    if (row.partition !== 'train') continue;
    for (const [field, literal] of annotations(row)) {
      if (!vocabulary.has(field)) vocabulary.set(field, new Set());
      vocabulary.get(field).add(literal);
      if (!intents.has(row.intent)) intents.set(row.intent, new Set());
      intents.get(row.intent).add(field);
    }
  }
  // Freeze every field with a finite training vocabulary of at most 50 forms.
  const surfaces = new Map();
  for (const [intent, fields] of intents) {
    const resolvers = [...fields].filter(field => vocabulary.get(field).size <= 50)
      .map(field => ({ kind: 'enum_check', field, locale, values: [...vocabulary.get(field)] }));
    surfaces.set(intent, resolvers);
  }
  const counts = counters();
  for (const row of rows) {
    if (row.partition !== 'test') continue;
    const resolvers = surfaces.get(row.intent) ?? [];
    const missing = resolvers.map(r => r.field);
    const args = { userText: row.utt, missing, state: {} };
    const answer = resolveDeterministicSlots({ resolvers }, args).resolved;
    const mention = resolveDeterministicSlots({
      resolvers: resolvers.map(r => ({ ...r, match: 'mention' })),
    }, args).resolved;
    const gold = annotations(row);
    counts.turns++;
    counts.goldFields += new Set(gold.map(([field]) => field)).size;
    counts.candidates += missing.length;
    for (const field of missing) {
      const expected = gold.filter(([name]) => name === field).map(([, value]) => value.normalize('NFC').toLocaleLowerCase(locale));
      if (expected.length) counts.positives++;
      for (const [mode, result] of Object.entries({ answer, mention })) {
        if (!Object.hasOwn(result, field)) continue;
        const value = result[field].normalize('NFC').toLocaleLowerCase(locale);
        counts[mode + (expected.includes(value) ? 'Correct' : 'Wrong')]++;
      }
    }
  }
  console.log([locale, ...Object.values(counts)].join(','));
  for (const key of Object.keys(totals)) totals[key] += counts[key];
}
console.log(['TOTAL', ...Object.values(totals)].join(','));
