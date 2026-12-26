import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime, HANDOFF_TO_HUMAN_MESSAGE } from '../../src/runtime/Runtime.js';
import type { HostGuardVerdict } from '../../src/runtime/select.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent, type AgentConfig } from '../../src/types/agentConfig.js';
import type { StreamPart } from '../../src/types/stream.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const FROM_TOOL = 'A colleague will call you today.';

/** A tool the application wrote, which hands off by returning `__handoff`. */
function handoffTool(name: string, target: string) {
  return defineTool({
    name,
    description: `CUSTOM ${name}`,
    input: z.object({ note: z.string() }),
    execute: async ({ note }) => ({
      __handoff: true,
      targetAgentId: target,
      reason: `custom: ${note}`,
      userMessage: FROM_TOOL,
    }),
  });
}

async function runTurn(
  agent: Partial<AgentConfig>,
  steps: ScriptedStep[],
  hostClassify?: () => Promise<HostGuardVerdict>,
) {
  const { model } = scriptedStreamModel(steps);
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Help.', model, ...agent })],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
    hostClassify,
  });
  const handle = runtime.run({ sessionId: 's', input: 'I need a person' });
  const events: StreamPart[] = [];
  let thrown: unknown;
  try {
    for await (const part of handle.events) events.push(part);
    await handle;
  } catch (error) {
    thrown = error;
  }
  const text = events.map((part) => (part.type === 'text-delta' ? part.payload.delta : '')).join('');
  const session = await runtime.getSession('s');
  return {
    text,
    thrown,
    events,
    errors: events.flatMap((part) => (part.type === 'error' ? [part.payload.error] : [])),
    handoffs: (session?.handoffHistory ?? []).map(({ to, reason }) => ({ to, reason })),
    toolsShown: (model.doStreamCalls[0]?.tools ?? []).map((tool) => ({
      name: tool.name,
      description: 'description' in tool ? tool.description : undefined,
    })),
  };
}

const call = (name: string, input: Record<string, unknown> = { note: 'hardship' }): ScriptedStep => ({
  tools: [{ name, input }],
});

describe('a custom tool hands off to a target the agent does not list', () => {
  it('fails the turn with an error that names the target, the agent, and the fix', async () => {
    const result = await runTurn(
      { tools: { get_human: handoffTool('get_human', 'human') } },
      [call('get_human')],
    );
    expect(String(result.thrown)).toMatch(/"agent".*"human".*handoffs/s);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('"human"');
    expect(result.handoffs).toEqual([]);
  });

  it('names the targets the agent does list', async () => {
    const result = await runTurn(
      { handoffs: ['billing'], tools: { get_human: handoffTool('get_human', 'human') } },
      [call('get_human')],
      async () => ({ action: 'transfer', targetAgentId: 'billing' }),
    );
    expect(String(result.thrown)).toMatch(/"human".*Listed targets: "billing"/s);
    expect(result.handoffs).toEqual([]);
  });

  it('hands off when the target is listed', async () => {
    const result = await runTurn(
      { handoffs: ['human'], tools: { get_human: handoffTool('get_human', 'human') } },
      [call('get_human')],
    );
    expect(result.thrown).toBeUndefined();
    expect(result.handoffs).toEqual([{ to: 'human', reason: 'custom: hardship' }]);
    expect(result.text).toBe(FROM_TOOL);
  });
});

it('accepts `targetAgent` as the name of the target', async () => {
  const tool = defineTool({
    name: 'get_human',
    description: 'Get a person.',
    input: z.object({}),
    execute: async () => ({ __handoff: true, targetAgent: 'human', reason: 'asked' }),
  });
  const result = await runTurn({ handoffs: ['human'], tools: { get_human: tool } }, [
    call('get_human', {}),
  ]);
  expect(result.handoffs).toEqual([{ to: 'human', reason: 'asked' }]);
});

describe('routing.transferTool: false', () => {
  const onlyCustom: Partial<AgentConfig> = {
    handoffs: ['human'],
    routing: { transferTool: false },
    tools: { get_human: handoffTool('get_human', 'human') },
  };

  it('shows the model only the custom tool, which still hands off', async () => {
    const result = await runTurn(onlyCustom, [call('get_human')]);
    expect(result.toolsShown.map((tool) => tool.name)).toEqual(['get_human']);
    expect(result.handoffs).toEqual([{ to: 'human', reason: 'custom: hardship' }]);
    expect(result.text).toBe(FROM_TOOL);
  });

  it('runs the output guards on the message of the custom tool', async () => {
    const result = await runTurn(
      {
        ...onlyCustom,
        validate: [
          {
            name: 'no-promises',
            validate: async () => ({ decision: 'block', confidence: 1, rationale: 'promise' }),
          },
        ],
      },
      [call('get_human')],
    );
    expect(result.text).toBe(HANDOFF_TO_HUMAN_MESSAGE);
    expect(result.handoffs).toHaveLength(1);
  });

  it('never transfers through the classifier when the model says nothing', async () => {
    const transfer = async (): Promise<HostGuardVerdict> => ({
      action: 'transfer',
      targetAgentId: 'human',
    });
    expect((await runTurn(onlyCustom, [{ text: '' }], transfer)).handoffs).toEqual([]);
    // The same silent turn does transfer while the built-in path is on.
    const builtIn = await runTurn({ ...onlyCustom, routing: undefined }, [{ text: '' }], transfer);
    expect(builtIn.handoffs).toHaveLength(1);
  });

  const talkThenHandOff: ScriptedStep[] = [
    { text: 'Let me check.', tools: [{ name: 'get_human', input: { note: 'hardship' } }] },
  ];

  it('takes back text written beside the custom tool', async () => {
    const result = await runTurn(onlyCustom, talkThenHandOff);
    const cancelled = result.events.filter((part) => part.type === 'text-cancel');
    expect(cancelled).toHaveLength(1);
    expect(result.handoffs).toHaveLength(1);
  });

  it('hands off without a word before it under strict dispatch', async () => {
    const strict = { transferTool: false, dispatch: 'strict' } as const;
    const result = await runTurn({ ...onlyCustom, routing: strict }, [
      { text: ' ', tools: [{ name: 'get_human', input: { note: 'hardship' } }] },
    ]);
    expect(result.text).toBe(FROM_TOOL);
    expect(result.handoffs).toHaveLength(1);
  });
});

describe('a custom tool named transfer_to_agent', () => {
  const custom = { transfer_to_agent: handoffTool('transfer_to_agent', 'human') };

  for (const field of ['tools', 'globalTools'] as const) {
    it(`replaces the built-in one when set in ${field}`, async () => {
      const result = await runTurn({ handoffs: ['human'], [field]: custom }, [
        call('transfer_to_agent'),
      ]);
      expect(result.toolsShown).toEqual([
        { name: 'transfer_to_agent', description: 'CUSTOM transfer_to_agent' },
      ]);
      expect(result.handoffs).toEqual([{ to: 'human', reason: 'custom: hardship' }]);
      expect(result.text).toBe(FROM_TOOL);
    });
  }
});
