import { expect, it } from 'bun:test';
import { QueuedTurnRunner, SerialTurnQueue } from '../inbound-runtime.js';

it('serializes overlapping requests and releases the conversation after a failed turn', async () => {
  const key = { platform: 'chat', businessId: 'cafe', threadId: 'order' };
  const lane = new SerialTurnQueue();
  const seen: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const request = () => new QueuedTurnRunner({
    async runTurn({ input }) {
      seen.push(input);
      if (input === 'first') {
        await gate;
        throw new Error('interrupted');
      }
      return { parts: [] };
    },
    async deliverSignal() { return { parts: [] }; },
  }, lane);

  const first = request().runTurn({ key, input: 'first' });
  const second = request().runTurn({ key, input: 'second' });
  await Promise.resolve();
  expect(seen).toEqual(['first']);
  release();
  await expect(first).rejects.toThrow('interrupted');
  await lane.waitForIdle();
  expect(seen).toEqual(['first', 'second']);
  expect(await second).toEqual({ parts: [] });
});

it('isolates overlapping bursts and fails every delivery in a failed batch', async () => {
  const key = { platform: 'chat', businessId: 'shop', threadId: 'one' };
  const seen: string[][] = [];
  const runner = new QueuedTurnRunner({
    async runTurn({ eventIds, input, userId }) {
      seen.push([userId!, ...eventIds!]);
      if (userId === 'a') throw new Error('store unavailable');
      expect(input).toBe('private');
      return { parts: [] };
    },
    async deliverSignal() { return { parts: [] }; },
  }, new SerialTurnQueue(), { strategy: 'debounce', debounceMs: 5 });
  const results = await Promise.allSettled([
    runner.runTurn({ key, input: 'x', userId: 'a', eventIds: ['1'] }),
    runner.runTurn({ key, input: 'private', userId: 'b', eventIds: ['2'] }),
    runner.runTurn({ key, input: 'y', userId: 'a', eventIds: ['3'] }),
  ]);
  expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'rejected']);
  expect(seen.sort()).toEqual([['a', '1', '3'], ['b', '2']]);
});
