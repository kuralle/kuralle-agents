import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  MemoryStore,
} from '@kuralle-agents/core';
import type { ChannelDriver, StreamPart } from '@kuralle-agents/core';

const stubModel = {} as import('ai').LanguageModel;

async function collectEvents(
  run: ReturnType<ReturnType<typeof createRuntime>['run']>,
): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];
  for await (const part of run.events) {
    parts.push(part);
  }
  await run;
  return parts;
}

describe('vNext offline procedure + triage (text Runtime)', () => {
  const billing = defineAgent({
    id: 'billing',
    instructions: 'You are the billing specialist. Mention billing in your reply.',
    model: stubModel,
  });

  const nameProcedure = defineProcedure<{ name?: string }>({
    id: 'name_intake',
    description: 'Collect a user name and save it to profile.',
    stateSchema: z.object({ name: z.string().min(1).optional() }),
    instructions: 'Collect the user name and save it.',
    actions: {
      save: {
        description: 'Save the confirmed name.',
        canRun: (s) => (s.name ? true : 'Need name'),
        effect: 'idempotent_write',
        execute: async ({ state }) => ({ saved: true, name: state.name }),
      },
    },
  });

  const booking = defineAgent({
    id: 'booking',
    instructions: 'You help users update their profile name.',
    model: stubModel,
    procedures: [nameProcedure],
  });

  const support = defineAgent({
    id: 'support',
    instructions: 'General support. Route billing questions to billing.',
    model: stubModel,
    routes: [{ agent: 'billing', when: 'billing or payment questions' }],
    agents: [billing],
    routing: { model: stubModel },
  });

  it('runs procedure tools across turns on one answering loop', async () => {
    let savedName: string | undefined;
    const driver: ChannelDriver = {
      async runAgentTurn(_node, ctx) {
        const update = (await ctx.tool('name_intake__update', { name: 'Jordan' })) as { ok?: boolean };
        expect(update.ok).toBe(true);
        const saved = (await ctx.tool('name_intake__save', {})) as { name?: string };
        savedName = saved.name;
        return { text: `Thanks, ${saved.name}.`, toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };

    const runtime = createRuntime({
      agents: [booking],
      defaultAgentId: 'booking',
      sessionStore: new MemoryStore(),
      defaultModel: stubModel,
    });

    const parts = await collectEvents(
      runtime.run({ sessionId: 'proc-session', input: 'Update my name to Jordan', driver }),
    );
    expect(savedName).toBe('Jordan');
    expect(parts.some((p) => p.type === 'done')).toBe(true);
  });

  it('hands off from support to billing specialist and stays pinned on billing', async () => {
    let seenAgents: string[] = [];
    const driver: ChannelDriver = {
      async runAgentTurn(_node, ctx) {
        seenAgents.push(ctx.runState.activeAgentId);
        if (ctx.runState.activeAgentId === 'support') {
          return {
            text: '',
            toolResults: [],
            control: { type: 'handoff', target: 'billing', reason: 'billing question' },
          };
        }
        return { text: 'Billing specialist here.', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };

    const runtime = createRuntime({
      agents: [support, billing],
      defaultAgentId: 'support',
      sessionStore: new MemoryStore(),
      defaultModel: stubModel,
    });

    const parts = await collectEvents(
      runtime.run({ sessionId: 'triage-session', input: 'I have a billing question', driver }),
    );
    expect(seenAgents).toEqual(['support', 'billing']);
    expect(parts.some((p) => p.type === 'handoff' && p.payload.targetAgent === 'billing')).toBe(true);
  });
});
