import { describe, expect, it } from 'bun:test';
import { executeModelToolCall } from '../../src/runtime/channels/executeModelTool.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import {
  CoreToolExecutor,
  defineTool,
  ToolTimeoutError,
} from '../../src/tools/effect/index.js';
import { setupDurableHarness } from '../core-durable/helpers.js';
import { createMockSession } from '../../src/testing/mocks.js';
import type { StreamPart } from '../../src/types/stream.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

describe('tool interim filler', () => {
  it('marks the interim line in the stream, and keeps it out of the reply', async () => {
    const lookup = defineTool({
      name: 'lookup',
      description: 'Lookup',
      interim: 'one sec…',
      interimAfterMs: 0,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { found: true };
      },
    });
    const { model } = scriptedStreamModel([
      { tools: [{ name: 'lookup', input: {} }] },
      { text: 'Found it.' },
    ]);
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'desk', instructions: 'Help.', model, tools: { lookup } })],
      defaultAgentId: 'desk',
    });
    const handle = runtime.run({ sessionId: 's1', input: 'Where is it?' });
    const spoken: Array<{ text: string; interim?: { toolName: string } }> = [];
    for await (const part of handle.events) {
      if (part.type === 'text-start') spoken.push({ text: '', interim: part.payload.interim });
      if (part.type === 'text-delta') spoken.at(-1)!.text += part.payload.delta;
    }
    expect(spoken).toEqual([
      { text: 'one sec…', interim: { toolName: 'lookup' } },
      { text: 'Found it.', interim: undefined },
    ]);
    expect((await handle).text).toBe('Found it.');
  });

  it('emits text-delta via onInterim before the tool completes', async () => {
    const parts: StreamPart[] = [];
    const slow = defineTool({
      name: 'lookup',
      description: 'Lookup',
      interim: 'one sec…',
      interimAfterMs: 10,
      execute: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { found: true };
      },
    });
    const executor = new CoreToolExecutor({
      tools: { lookup: slow },
      onInterim: (message) => {
        const id = crypto.randomUUID();
        parts.push({ channel: 'client', type: 'text-start', payload: { id } });
        parts.push({ channel: 'client', type: 'text-delta', payload: { id, delta: message } });
        parts.push({ channel: 'client', type: 'text-end', payload: { id } });
      },
    });
    const session = createMockSession({ id: 's1' });

    const result = await executor.execute({ name: 'lookup', args: {}, session });
    expect(result).toEqual({ found: true });
    expect(parts.some((p) => p.type === 'text-delta' && p.payload.delta === 'one sec…')).toBe(true);
  });

  it('does not emit filler when interim is unset', async () => {
    const parts: StreamPart[] = [];
    const fast = defineTool({
      name: 'ping',
      description: 'Ping',
      execute: async () => ({ ok: true }),
    });
    const executor = new CoreToolExecutor({
      tools: { ping: fast },
      onInterim: (message) => {
        const id = crypto.randomUUID();
        parts.push({ channel: 'client', type: 'text-start', payload: { id } });
        parts.push({ channel: 'client', type: 'text-delta', payload: { id, delta: message } });
        parts.push({ channel: 'client', type: 'text-end', payload: { id } });
      },
    });
    const session = createMockSession({ id: 's1' });

    await executor.execute({ name: 'ping', args: {}, session });
    expect(parts.filter((p) => p.type === 'text-delta')).toHaveLength(0);
  });
});

describe('tool timeoutMs', () => {
  it('throws ToolTimeoutError when execution exceeds timeoutMs', async () => {
    const hung = defineTool({
      name: 'hung',
      description: 'Never finishes in time',
      timeoutMs: 20,
      execute: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { done: true };
      },
    });
    const executor = new CoreToolExecutor({ tools: { hung } });
    const session = createMockSession({ id: 's1' });

    await expect(executor.execute({ name: 'hung', args: {}, session })).rejects.toBeInstanceOf(
      ToolTimeoutError,
    );
  });

  it('routes timeout through executeModelToolCall as toolErrorResult', async () => {
    const hung = defineTool({
      name: 'hung',
      description: 'Hung',
      timeoutMs: 20,
      execute: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { ok: true };
      },
    });
    const { session, runStore, runState } = await setupDurableHarness('timeout-sess', 'timeout-run');
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: { hung } }),
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });

    const outcome = await executeModelToolCall(
      ctx,
      { toolName: 'hung', input: {}, toolCallId: 'tc-1' },
      { hung },
    );
    expect(outcome.failed).toBe(true);
    expect(outcome.result).toMatchObject({ error: true, message: expect.stringContaining('timeout') });
  });

  it('completes normally when timeoutMs is unset', async () => {
    const slow = defineTool({
      name: 'slow',
      description: 'Slow but allowed',
      execute: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { ok: true };
      },
    });
    const executor = new CoreToolExecutor({ tools: { slow } });
    const session = createMockSession({ id: 's1' });

    await expect(executor.execute({ name: 'slow', args: {}, session })).resolves.toEqual({
      ok: true,
    });
  });

  it('clears the timeout timer on normal completion (no late throw)', async () => {
    const quick = defineTool({
      name: 'quick',
      description: 'Finishes before timeout',
      timeoutMs: 100,
      execute: async () => ({ ok: true }),
    });
    const executor = new CoreToolExecutor({ tools: { quick } });
    const session = createMockSession({ id: 's1' });

    await executor.execute({ name: 'quick', args: {}, session });
    await new Promise((r) => setTimeout(r, 150));
  });
});
