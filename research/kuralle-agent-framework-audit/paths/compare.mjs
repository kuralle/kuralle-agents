import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCase as after } from './cases.mjs';

if (!process.argv[2]) throw new Error('Pass the prepared baseline directory containing cases.mjs');
const { runCase: before } = await import(pathToFileURL(resolve(process.argv[2], 'cases.mjs')).href);

for (const [mode, config, names] of [
  ['delayed', { model: 0, tool: 0, store: 2, chunk: 0 },
    ['chat', 'lookup', 'headless', 'headless-action', 'sql-lookup']],
  ['paced', { model: 10, tool: 5, store: 0, chunk: 1 },
    ['routes-only', 'mixed-binding-transfer', 'collect-partial', 'auto-search', 'tool-search']],
]) {
  for (let sample = -1; sample < 20; sample++) {
    for (const name of names) {
      const pair = {};
      for (const run of sample % 2 ? [before, after] : [after, before]) {
        const row = await run(name, config);
        assert.deepEqual(row.errors, [], name);
        assert.deepEqual(row.issues, [], name);
        const revision = run === before ? 'before' : 'after';
        pair[revision] = row;
        if (sample >= 0) {
          console.log(JSON.stringify({ revision, mode, sample, ...row }));
        }
      }
      assert.ok(pair.after.reads < pair.before.reads, name + ' session reads');
      assert.ok(pair.after.writes <= pair.before.writes, name + ' session writes');
      const skipped = ['routes-only', 'mixed-binding-transfer', 'collect-partial'].includes(name);
      assert.equal(pair.after.calls, pair.before.calls - Number(skipped), name + ' provider requests');
    }
  }
}
