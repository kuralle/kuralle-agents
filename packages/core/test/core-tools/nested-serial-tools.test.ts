import { expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import type { ToolContext } from '../../src/types/run-context.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

async function run(calls: string[], tools: Record<string, (ctx: ToolContext) => Promise<unknown>>, parallel: string[] = []) {
  const { model } = scriptedStreamModel([
    { tools: calls.map((name) => ({ name, input: {} })) },
    { text: 'Done.' },
  ]);
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model,
        tools: Object.fromEntries(
          Object.entries(tools).map(([name, execute]) => [
            name,
            defineTool({
              name,
              description: name,
              input: z.object({}),
              parallelSafe: parallel.includes(name),
              execute: async (_args, ctx) => execute(ctx!),
            }),
          ]),
        ),
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
  });
  return runtime.run({ sessionId: 'nested-serial', input: 'Go' });
}

function tracker() {
  let running = 0;
  const seen = { most: 0, ran: 0 };
  const work = async () => {
    seen.most = Math.max(seen.most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return ++seen.ran;
  };
  return { seen, work };
}

it('runs a tool that calls a tool that calls a tool', async () => {
  const results: unknown[] = [];
  await run(['outer'], {
    outer: async (ctx) => results.push(await ctx.tool('middle', {})),
    middle: (ctx) => ctx.tool('inner', {}),
    inner: async () => 'inner result',
  });
  expect(results).toEqual(['inner result']);
});

it('still runs the calls of one tool one at a time', async () => {
  const { seen, work } = tracker();
  await run(['outer'], {
    outer: (ctx) => Promise.all([ctx.tool('inner', {}), ctx.tool('inner', {}), ctx.tool('inner', {})]),
    inner: work,
  });
  expect(seen).toEqual({ most: 1, ran: 3 });
});

it('still runs them one at a time when two parallel tools make them', async () => {
  const { seen, work } = tracker();
  await run(
    ['first', 'second'],
    { first: (ctx) => ctx.tool('inner', {}), second: (ctx) => ctx.tool('inner', {}), inner: work },
    ['first', 'second'],
  );
  expect(seen).toEqual({ most: 1, ran: 2 });
});
