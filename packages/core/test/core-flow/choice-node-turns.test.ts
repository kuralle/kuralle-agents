import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { TextDriver } from '../../src/runtime/channels/TextDriver.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { collect, decide, defineFlow, reply } from '../../src/types/flow.js';
import { mockV3GenerateResult, mockV3ReplyModel } from '../helpers/mockLanguageModelV3Results.js';

const TOPICS = [{ id: 'billing', label: 'Billing' }, { id: 'support', label: 'Support' }];
const PLANS = [{ id: 'basic', label: 'Basic' }, { id: 'pro', label: 'Pro' }];

/** The text driver, except that the host turn always opens the agent's only flow. */
class EnteringDriver extends TextDriver {
  override async runAgentTurn(
    ...[node, ctx]: Parameters<TextDriver['runAgentTurn']>
  ): ReturnType<TextDriver['runAgentTurn']> {
    if (ctx.runState.activeFlow) return super.runAgentTurn(node, ctx);
    return { text: '', toolResults: [], control: { type: 'enterFlow', flowName: 'only' } };
  }
}

/** A two-menu flow, and what the customer sees on each turn. */
function helpdesk() {
  const decided: unknown[] = [];
  const done = reply({ id: 'done', instructions: '', response: () => 'All set.', next: () => ({ end: 'done' }) });
  const plan = decide({
    id: 'plan', instructions: 'Which plan?', choices: PLANS,
    schema: z.object({ choice: z.string() }), decide: () => done,
  });
  const topic = decide({
    id: 'topic', instructions: 'What do you need?', choices: TOPICS,
    schema: z.object({ choice: z.string() }),
    decide: (data) => {
      decided.push(data);
      return (data as { choice: string }).choice === 'billing' ? plan : done;
    },
  });
  const flow = defineFlow({
    name: 'only', description: 'help', start: topic, nodes: [topic, plan, done],
  });
  // Any input the deterministic matcher does not recognise picks none of the choices.
  const controlModel = new MockLanguageModelV3({
    doGenerate: async () => mockV3GenerateResult('{"choice":"__none"}') as never,
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', model: mockV3ReplyModel(), controlModel, flows: [flow] })],
    defaultAgentId: 'a',
    sessionStore: new MemoryStore(),
  });
  const driver = new EnteringDriver();
  const say = async (input: string) => {
    const seen: string[] = [];
    const handle = runtime.run({ sessionId: 's', input, driver });
    for await (const part of handle.events) {
      if (part.type === 'interactive') seen.push(`menu: ${part.payload.prompt}`);
      if (part.type === 'text-delta') seen.push(part.payload.delta);
    }
    await handle;
    return seen;
  };
  return { say, decided };
}

describe('a node with choices', () => {
  it('shows the menu when the input picks none of them, and waits', async () => {
    const { say, decided } = helpdesk();
    expect(await say('hello, I need help')).toEqual(['menu: What do you need?']);
    expect(await say('not sure')).toEqual(['menu: What do you need?']);
    expect(decided).toEqual([]);
  });

  it('shows only the next menu once a choice is made', async () => {
    const { say } = helpdesk();
    await say('hello');
    expect(await say('billing')).toEqual(['menu: Which plan?']);
    expect(await say('pro')).toEqual(['All set.']);
  });

  it('does not show a menu that the opening message already answers', async () => {
    const { say } = helpdesk();
    expect(await say('billing')).toEqual(['menu: Which plan?']);
  });
});

it('shows the choices of a collect node once, after its question', async () => {
  const size = collect({
    id: 'size', schema: z.object({ size: z.string(), name: z.string() }),
    choices: [{ id: 's', label: 'Small' }], instructions: () => 'Pick a size',
    ask: (missing) => `Need: ${missing.join(', ')}`,
    onComplete: () => ({ end: 'done' }),
  });
  const flow = defineFlow({ name: 'only', description: 'order', start: size, nodes: [size] });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', model: mockV3ReplyModel(), flows: [flow] })],
    defaultAgentId: 'a',
    sessionStore: new MemoryStore(),
  });
  const turns: string[][] = [];
  for (const input of ['I want to order', 'hmm']) {
    const seen: string[] = [];
    const handle = runtime.run({
      sessionId: 's', input,
      driver: new EnteringDriver(),
    });
    for await (const part of handle.events) {
      if (part.type === 'interactive') seen.push('menu');
      if (part.type === 'text-delta') seen.push(part.payload.delta);
    }
    await handle;
    turns.push(seen);
  }
  expect(turns[0]).toEqual(['Need: size, name', 'menu']);
  expect(turns[1]).not.toContain('menu');
});
