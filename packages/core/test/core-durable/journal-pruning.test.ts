import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { defineAgent } from '../../src/types/agentConfig.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { stubModel } from './helpers.js';
import type { ChannelDriver } from '../../src/types/channel.js';

const defaultAgentId = 'agent-1';

describe('conversation-run journal pruning', () => {
  it('a new user turn on the conversation run re-executes the same tool+args in a new epoch', async () => {
    const sessionId = 'conv-prune-sess';
    const store = new MemoryStore();
    const executions = { count: 0 };
    const ping = defineTool({
      name: 'ping',
      description: 'ping',
      input: z.object({ n: z.number() }),
      execute: async () => {
        executions.count += 1;
        return { n: executions.count };
      },
    });
    const driver: ChannelDriver = {
      async runAgentTurn(_node, ctx) {
        await ctx.tool('ping', { n: 1 });
        return { text: 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };
    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: defaultAgentId,
          model: stubModel,
          instructions: 'ok',
          tools: { ping },
        }),
      ],
      defaultAgentId,
      sessionStore: store,
      defaultModel: stubModel,
    });

    await runtime.run({ sessionId, input: 'one', driver });
    expect(executions.count).toBe(1);
    await runtime.run({ sessionId, input: 'two', driver });
    expect(executions.count).toBe(2);
    const steps = await new SessionRunStore(store, sessionId).getSteps(sessionId);
    const pings = steps.filter((step) => step.name === 'ping');
    expect(pings).toHaveLength(1);
    expect(pings[0]!.epoch).toBe(2);
    expect(pings[0]!.result).toEqual({ n: 2 });
  });
});
