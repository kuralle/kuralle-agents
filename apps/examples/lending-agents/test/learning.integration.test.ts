import { afterEach, expect, test } from 'vitest';
import { sales } from '../src/apps/sales/index.js';
import { approve, listPlaybooks, rollBack } from '../src/learning/decide.js';
import { compareRuns } from '../src/learning/compare.js';
import { readActiveLessons } from '../src/platform/playbook.js';
import { startHarness, type Harness } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const propose = (version: number, status: 'proposed' | 'rejected', guidance: string) =>
  harness!.database.query('INSERT INTO playbooks (version, status, lessons, created_at) VALUES ($1, $2, $3, now())', [
    version,
    status,
    JSON.stringify([{ situation: 'they hesitate', guidance }]),
  ]);

test('lessons are used only after approval, and a rollback restores the earlier ones', async () => {
  harness = await startHarness(sales, []);
  await propose(1, 'proposed', 'first');
  expect(await readActiveLessons(harness!.database)).toEqual([]);

  await approve(harness!.database, 1, 'Reviewer');
  await propose(2, 'proposed', 'second');
  await approve(harness!.database, 2, 'Reviewer');
  expect(await readActiveLessons(harness!.database)).toMatchObject([{ guidance: 'second' }]);

  await rollBack(harness!.database, 1, 'Reviewer');
  expect(await readActiveLessons(harness!.database)).toMatchObject([{ guidance: 'first' }]);
  await rollBack(harness!.database, 0, 'Reviewer');
  expect(await readActiveLessons(harness!.database)).toEqual([]);
});

test('a playbook that failed its evaluation cannot be approved, and the one in use stays', async () => {
  harness = await startHarness(sales, []);
  await propose(1, 'proposed', 'first');
  await approve(harness!.database, 1, 'Reviewer');
  await propose(2, 'rejected', 'worse');
  await expect(approve(harness!.database, 2, 'Reviewer')).rejects.toThrow('Version 2 is not proposed.');
  expect((await listPlaybooks(harness!.database)).map(({ status }) => status)).toEqual(['active', 'rejected']);
});

const runs = (name: string, passes: boolean[], overall = 4.8) =>
  passes.map((passed) => ({ name, passed, overall, problems: [], toolsCalled: [], transcript: [], verdict: { scores: {}, overall, pass: passed, summary: '' } }));

test('one unlucky run does not block new lessons, a scenario that breaks does', () => {
  const current = [...runs('a', [true, true, true]), ...runs('b', [true, true, true])];
  expect(compareRuns(current, [...runs('a', [true, true, false]), ...runs('b', [true, true, true])]).acceptable).toBe(true);
  expect(compareRuns(current, [...runs('a', [true, false, false]), ...runs('b', [true, true, true])]).acceptable).toBe(false);
  expect(compareRuns(current, [...runs('a', [true, true, true], 4.4), ...runs('b', [true, true, true], 4.4)]).acceptable).toBe(false);
});
