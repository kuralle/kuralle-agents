import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent, type AgentConfig } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const MESSAGE = 'A colleague will call you today.';

const toHuman = defineTool({
  name: 'to_human',
  description: 'Hand the customer to a person',
  input: z.object({}),
  execute: async () => ({ __handoff: true, targetAgentId: 'human', reason: 'hardship', userMessage: MESSAGE }),
});
const lookup = defineTool({
  name: 'lookup',
  description: 'Look up the loan',
  input: z.object({}),
  execute: async () => ({ due: 4200 }),
});

/** The text events one turn sends to the client, without their ids. */
async function textEvents(steps: ScriptedStep[], agent: Partial<AgentConfig> = {}) {
  const { model } = scriptedStreamModel(steps);
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model,
        tools: { to_human: toHuman, lookup },
        handoffs: ['human'],
        routing: { transferTool: false },
        ...agent,
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
  });
  const handle = runtime.run({ sessionId: 's', input: 'I lost my job' });
  const events: string[][] = [];
  for await (const part of handle.events) {
    if (part.type === 'text-delta') events.push([part.type, part.payload.delta]);
    else if (part.type.startsWith('text-')) events.push([part.type]);
  }
  await handle;
  return events;
}

const one = (text: string) => [['text-start'], ['text-delta', text], ['text-end']];

const accepts = (streamGranularity: 'sentence' | 'turn'): Partial<AgentConfig> => ({
  validate: [
    { name: 'ok', streamGranularity, validate: async () => ({ decision: 'continue', confidence: 1 }) },
  ],
});
const streaming: Array<[string, Partial<AgentConfig>]> = [
  ['token', {}],
  ['sentence', accepts('sentence')],
  ['turn', accepts('turn')],
];

describe.each(streaming)('text events with %s streaming', (_mode, agent) => {
  it.each([
    ['no text block', undefined],
    ['an empty text block', ['']],
    ['a blank text block', ['\n']],
  ])('are only the handoff message when the model sends %s with the call', async (_name, text) => {
    const steps = [{ text, tools: [{ name: 'to_human', input: {} }] }];
    expect(await textEvents(steps, agent)).toEqual(one(MESSAGE));
  });

  it('are none when the turn has no text', async () => {
    expect(await textEvents([{ text: [''] }], { ...agent, handoffs: undefined })).toEqual([]);
  });

  it('are the answer alone when an empty block comes before a tool call', async () => {
    const steps = [{ text: [''], tools: [{ name: 'lookup', input: {} }] }, { text: 'You owe 4200.' }];
    expect(await textEvents(steps, agent)).toEqual(one('You owe 4200.'));
  });
});
