import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineProcedure } from '../../src/harness/procedure.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent, type AgentConfig } from '../../src/types/agentConfig.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const sessionId = 'interrupted-tool';
const call = (...names: string[]) => ({ tools: names.map((name) => ({ name, input: {} })) });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** The user speaks over a tool that is running, and speaks again. Returns what the model then reads. */
async function interruptDuring(
  toolName: string,
  build: (work: () => Promise<{ refunded: number }>) => Pick<AgentConfig, 'tools' | 'procedures'>,
  asked: ReturnType<typeof call> = call(toolName),
) {
  const started = gate();
  const service = gate();
  let refunds = 0;
  const { model, calls } = scriptedStreamModel([asked, { text: 'It is done.' }]);
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'desk',
        instructions: 'Help.',
        model,
        ...build(async () => {
          started.open();
          await service.opened;
          refunds += 1;
          return { refunded: 40 };
        }),
      }),
    ],
    defaultAgentId: 'desk',
    sessionStore: new MemoryStore(),
  });
  const bargeIn = new AbortController();
  const first = runtime.run({ sessionId, input: 'Refund order 7.', abortSignal: bargeIn.signal });
  void Promise.resolve(first).catch(() => {});
  await started.opened;
  bargeIn.abort();
  const second = runtime.run({ sessionId, input: 'Hello? My refund?' });
  const answeredWhileRunning = await Promise.race([
    Promise.resolve(second).then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  service.open();
  const { text } = await second;
  return { refunds, text, answeredWhileRunning, read: calls.at(-1)?.prompt };
}

describe('a user who interrupts a running tool', () => {
  it('a tool finishes, and the next turn knows its result', async () => {
    const turn = await interruptDuring('refund', (work) => ({
      tools: { refund: defineTool({ name: 'refund', description: 'Refund', execute: work }) },
    }));

    expect(turn.read).toContain('"refunded":40');
    expect(turn.read).not.toContain('CANCELLED');
    expect(turn).toMatchObject({ refunds: 1, text: 'It is done.' });
  });

  it('the calls that a tool makes also finish', async () => {
    let fees = 0;
    const turn = await interruptDuring('refund', (work) => ({
      tools: {
        refund: defineTool({
          name: 'refund',
          description: 'Refund',
          execute: async (_args, ctx) => {
            const refund = await work();
            return { ...refund, ...((await ctx!.tool('fee', {})) as object) };
          },
        }),
        fee: defineTool({ name: 'fee', description: 'Fee', interruptible: true, execute: async () => ({ fee: ++fees }) }),
      },
    }));

    expect(turn.read).toContain('"fee":1');
    expect(fees).toBe(1);
  });

  it('a tool that is waiting for its turn does not start', async () => {
    let emails = 0;
    const turn = await interruptDuring(
      'refund',
      (work) => ({
        tools: {
          refund: defineTool({ name: 'refund', description: 'Refund', execute: work }),
          email: defineTool({ name: 'email', description: 'Email', execute: async () => { emails += 1; } }),
        },
      }),
      call('refund', 'email'),
    );

    expect(emails).toBe(0);
    expect(turn.read).toContain('Not executed');
    expect(turn.read).toContain('"refunded":40');
  });

  it('an interruptible tool does not delay the next turn, and its outcome is reported as unknown', async () => {
    const turn = await interruptDuring('refund', (work) => ({
      tools: { refund: defineTool({ name: 'refund', description: 'Refund', interruptible: true, execute: work }) },
    }));

    expect(turn.answeredWhileRunning).toBe(true);
    expect(turn.read).toContain('OUTCOME_UNKNOWN');
    expect(turn.read).not.toContain('CANCELLED');
  });

  const procedure = (effect: 'read' | 'non_idempotent_write', work: () => Promise<unknown>) =>
    defineProcedure({
      id: 'order',
      description: 'Orders',
      stateSchema: z.object({ note: z.string().optional() }),
      instructions: 'Help with orders.',
      actions: { act: { description: 'Act', effect, execute: work } },
    });

  it('a procedure action that writes finishes', async () => {
    const turn = await interruptDuring('order__act', (work) => ({
      procedures: [procedure('non_idempotent_write', work)],
    }));

    expect(turn.answeredWhileRunning).toBe(false);
    expect(turn.read).toContain('"refunded":40');
  });

  it('a procedure action that only reads stops', async () => {
    const turn = await interruptDuring('order__act', (work) => ({
      procedures: [procedure('read', work)],
    }));

    expect(turn.answeredWhileRunning).toBe(true);
  });
});
