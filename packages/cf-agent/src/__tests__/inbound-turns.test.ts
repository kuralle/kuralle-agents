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
