import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

async function reply(steps: ScriptedStep[]) {
  const lookup = defineTool({
    name: 'raise_dispute',
    description: 'Raise a dispute',
    input: z.object({}),
    execute: async () => ({ ok: true }),
  });
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model: scriptedStreamModel(steps).model,
        tools: { raise_dispute: lookup },
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
  });
  const handle = runtime.run({ sessionId: 'joins', input: 'hi' });
  let streamed = '';
  for await (const part of handle.events) {
    if (part.type === 'text-delta') streamed += part.payload.delta;
  }
  return { streamed, text: (await handle).text };
}

const same = (text: string) => ({ streamed: text, text });

describe('text of separate blocks in one reply', () => {
  it('puts a blank line between the text before and after a tool call', async () => {
    expect(
      await reply([
        { text: 'Shall I raise a dispute?', tools: [{ name: 'raise_dispute', input: {} }] },
        { text: "I've raised a dispute" },
      ]),
    ).toEqual(same("Shall I raise a dispute?\n\nI've raised a dispute"));
  });

  it('puts a blank line between two text blocks of one step', async () => {
    expect(await reply([{ text: ['First.', 'Second.'] }])).toEqual(same('First.\n\nSecond.'));
  });

  it('adds nothing when the model already left whitespace at the join', async () => {
    expect(await reply([{ text: ['First.\n', 'Second.', ' Third.'] }])).toEqual(
      same('First.\nSecond. Third.'),
    );
  });

  it('leaves the deltas inside one block alone', async () => {
    expect(await reply([{ text: [['Hello', ' ', 'world.']] }])).toEqual(same('Hello world.'));
    expect(await reply([{ text: [['un', 'believ', 'able']] }])).toEqual(same('unbelievable'));
  });
});
