import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { defineAgent } from '../../src/types/agentConfig.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { stubModel } from '../core-durable/helpers.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import type { StreamPart } from '../../src/types/stream.js';

describe('G16: handoff rebuilds full agent surface', () => {
  it('target agent tool resolves after handoff (no Unknown tool)', async () => {
    let bToolRan = false;
    const bOnlyTool = defineTool({
      name: 'b_only_tool',
      description: 'Executor tool unique to agent B',
      input: z.object({}),
      execute: async () => {
        bToolRan = true;
        return { ok: true };
      },
    });

    const agentB = defineAgent({
      id: 'B',
      instructions: 'I am B',
      tools: { b_only_tool: bOnlyTool },
      model: stubModel,
    });

    const agentA = defineAgent({
      id: 'A',
      instructions: 'I am A',
      agents: [agentB],
      routes: [{ agent: 'B', when: 'transfer to B' }],
      model: stubModel,
    });

    const driver: ChannelDriver = {
      async runAgentTurn(_node, ctx) {
        if (ctx.runState.activeAgentId === 'A') {
          return { text: '', toolResults: [], control: { type: 'handoff', target: 'B', reason: 'to B' } };
        }
        await ctx.tool('b_only_tool', {});
        return { text: 'Done by B.', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: 'x' };
      },
    };

    const sessionStore = new MemoryStore();
    const sessionId = 'g16-handoff-surface';
    const runId = sessionId;

    const runtime = createRuntime({
      agents: [agentA, agentB],
      defaultAgentId: 'A',
      sessionStore,
      defaultModel: stubModel,
      maxHandoffs: 2,
    });

    const parts: StreamPart[] = [];
    const handle = runtime.run({ sessionId, input: 'start', driver });
    for await (const part of handle.events) {
      parts.push(part);
    }
    await handle;

    const runStore = new SessionRunStore(sessionStore, sessionId);
    const state = await runStore.getRunState(runId);
    expect(state?.activeAgentId).toBe('B');
    expect(bToolRan).toBe(true);
    expect(
      parts.some((part) => part.type === 'error' && String(part.payload.error).includes('Unknown tool')),
    ).toBe(false);
  });
});
