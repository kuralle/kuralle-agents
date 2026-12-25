import { describe, expect, it } from 'bun:test';
import { executeModelToolCall } from '../../src/runtime/channels/executeModelTool.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import {
  CoreToolExecutor,
  defineTool,
  ToolTimeoutError,
} from '../../src/tools/effect/index.js';
import { TraceRecorder } from '../../src/runtime/TraceRecorder.js';
import { setupDurableHarness } from '../core-durable/helpers.js';
import { createMockSession } from '../../src/testing/mocks.js';
import type { StreamPart } from '../../src/types/stream.js';

describe('tool interim filler', () => {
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

describe('defineTool filler alias convergence', () => {
  it('maps filler and estimatedDurationMs to interim fields', async () => {
    const parts: string[] = [];
    const legacy = defineTool({
      name: 'legacy',
      description: 'Legacy filler',
      filler: 'hold on…',
      estimatedDurationMs: 10,
      execute: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ok: true };
      },
    });
    expect(legacy.interim).toBe('hold on…');
    expect(legacy.interimAfterMs).toBe(10);

    const executor = new CoreToolExecutor({
      tools: { legacy },
      onInterim: (msg) => parts.push(msg),
    });
    await executor.execute({ name: 'legacy', args: {}, session: createMockSession({ id: 's1' }) });
    expect(parts).toEqual(['hold on…']);
  });
});

describe('trace recorder node span attribution', () => {
  it('attributes node spans to the active agent', () => {
    const recorder = new TraceRecorder({ sessionId: 'trace-extraction', agentId: 'intake' });
    recorder.record({ channel: 'internal', type: 'node-enter', payload: { nodeName: 'contact' } });
    recorder.record({ channel: 'internal', type: 'node-exit', payload: { nodeName: 'contact' } });
    recorder.record({ channel: 'client', type: 'done', payload: { sessionId: 'trace-extraction' } });

    const node = recorder.finish({ text: '', toolResults: [] }).spans.find((span) => span.kind === 'node');
    expect(node?.attributes).toMatchObject({ agentId: 'intake', nodeId: 'contact' });
  });
});
