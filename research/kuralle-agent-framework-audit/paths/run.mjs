import { groups, liveCases, runCase } from './cases.mjs';
import { appendFileSync, writeFileSync } from 'node:fs';
const live = process.argv.includes('--live');
const config = {
  live,
  model: live ? 0 : Number(process.env.MODEL_MS ?? 10),
  store: Number(process.env.STORE_MS ?? 0),
  tool: Number(process.env.TOOL_MS ?? 5),
  chunk: live ? 0 : Number(process.env.CHUNK_MS ?? 1),
};
const names = process.env.CASES?.split(',') ?? (live ? liveCases : Object.values(groups).flat());
const n = Number(process.env.N ?? (live ? 1 : 20));
const file = process.argv[2];
if (
  !file?.endsWith('.jsonl') ||
  !Number.isInteger(n) ||
  n < 1 ||
  !Object.values(config)
    .slice(1)
    .every((x) => Number.isFinite(x) && x >= 0)
)
  throw Error('Usage: bun run.mjs output.jsonl [--live]');
if (live && names.some((n) => !liveCases.includes(n))) throw Error('Select a supported live case');
if (live && !process.env.OPENAI_API_KEY) throw Error('Live mode requires OPENAI_API_KEY');
writeFileSync(file, '', { flag: 'wx' });
let failed = false;
for (let i = live ? 0 : -1; i < n; i++) {
  const offset = ((i + 1) * 13) % names.length;
  for (const name of [...names.slice(offset), ...names.slice(0, offset)]) {
    try {
      const row = await runCase(name, config);
      const errors = [...row.errors, ...row.issues];
      const expected = {
        'guarded-template': 'input processor skipped',
        'guarded-collect': 'input processor skipped',
        empty: 'no response surface',
        negative: 'accepted negated day',
        'mixed-question': 'ignored question',
      }[name];
      const unexpected = errors.some((x) => x !== expected);
      if (unexpected) failed = true;
      if (i >= 0) appendFileSync(file, JSON.stringify({ sample: i, config, ...row }) + '\n');
      if (i === 0 || live || unexpected)
        console.log(name, row.calls, row.reads, row.writes, row.first, row.ms, errors.join(','));
    } catch (e) {
      failed = true;
      console.error(name, live ? e.name : e.stack?.split('\n').slice(0, 4).join(' '));
      if (i >= 0)
        appendFileSync(file, JSON.stringify({ sample: i, config, name, failed: e.name }) + '\n');
    }
  }
}
if (failed) process.exitCode = 1;
