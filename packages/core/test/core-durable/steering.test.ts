import { expect, it } from 'bun:test';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { TurnCoordinator } from '../../src/runtime/TurnCoordinator.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import { stubModel } from './helpers.js';

it('a targeted correction waits for a protected effect and drops late speech across runtimes', async () => {
  const order: string[] = [];
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const writing = new Promise<void>(resolve => { release = resolve; });
  const write = defineTool({
    name: 'write', description: 'Write', interruptible: false,
    execute: async (_, ctx) => {
      started();
      await writing;
      ctx?.abortSignal?.throwIfAborted();
      order.push('committed');
      return 'ok';
    },
  });
  const config = {
    agents: [defineAgent({ id: 'a', model: stubModel, tools: { write } })],
    defaultAgentId: 'a', sessionStore: new MemoryStore(), coordinator: new TurnCoordinator(),
  };
  const driver: ChannelDriver = {
    async runAgentTurn(_, ctx) {
      if (!order.length) {
        await ctx.tool('write', {});
        ctx.emit({ channel: 'client', type: 'text-delta', payload: { id: 'stale', delta: 'obsolete' } });
        ctx.abortSignal?.throwIfAborted();
      }
      order.push('answered');
      return { text: 'done', toolResults: [] };
    },
    async awaitUser() { return { type: 'message', input: '' }; },
  };
  const opts = { sessionId: 's', userId: 'u', driver, input: 'book', idempotencyKey: '1' };
  const first = createRuntime(config).run(opts);
  await ready;
  const second = createRuntime(config).run({ ...opts, input: 'change', supersedes: '1', idempotencyKey: '2' });
  release();
  const text: string[] = [];
  for await (const part of first.events) if (part.type === 'text-delta') text.push(part.payload.delta);
  await expect(first).rejects.toThrow('Superseded');
  await second;
  expect(text).toEqual([]);
  expect(order).toEqual(['committed', 'answered']);
});
