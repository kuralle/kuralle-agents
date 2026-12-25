import { describe, expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { makeTestSession, stubModel } from '../core-durable/helpers.js';
import {
  consumePendingUserInput,
  hasPendingUserInput,
  peekPendingUserInput,
  setPendingUserInput,
} from '../../src/runtime/channels/inputBuffer.js';
import type { ChannelDriver } from '../../src/types/channel.js';

describe('H3 per-session turn lock', () => {
  it('does not drop user input when two runs overlap on the same session', async () => {
    const sessionStore = new MemoryStore();
    const sessionId = 'overlap-sess';
    const driver: ChannelDriver = {
      async runAgentTurn() {
        return { text: 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: 'x' };
      },
    };

    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel })],
      defaultAgentId: 'a',
      sessionStore,
      defaultModel: stubModel,
    });

    const h1 = runtime.run({ sessionId, input: 'A', driver });
    const h2 = runtime.run({ sessionId, input: 'B', driver });
    await Promise.all([h1, h2]);

    const runStore = new SessionRunStore(sessionStore, sessionId);
    const runState = await runStore.getRunState(sessionId);
    const userInputs = (runState?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => String(m.content));
    expect(userInputs).toContain('A');
    expect(userInputs).toContain('B');
  });

  it('serializes overlapping runs so only one turn body is in flight per session', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let turn = 0;
    const order: string[] = [];

    const driver: ChannelDriver = {
      async runAgentTurn() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        turn += 1;
        const id = turn;
        order.push(`start-${id}`);
        await new Promise((r) => setTimeout(r, 40));
        order.push(`end-${id}`);
        inFlight -= 1;
        return { text: 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: 'x' };
      },
    };

    const sessionStore = new MemoryStore();
    const sessionId = 'serial-sess';
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel })],
      defaultAgentId: 'a',
      sessionStore,
      defaultModel: stubModel,
    });

    const h1 = runtime.run({ sessionId, input: 'first', driver });
    const h2 = runtime.run({ sessionId, input: 'second', driver });
    await Promise.all([h1, h2]);

    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('allows concurrent runs on different sessionIds', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const driver: ChannelDriver = {
      async runAgentTurn() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 50));
        inFlight -= 1;
        return { text: 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: 'x' };
      },
    };

    const sessionStore = new MemoryStore();
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel })],
      defaultAgentId: 'a',
      sessionStore,
      defaultModel: stubModel,
    });

    await Promise.all([
      runtime.run({ sessionId: 'sess-A', input: 'a', driver }),
      runtime.run({ sessionId: 'sess-B', input: 'b', driver }),
    ]);

    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it('does not wedge the queue when the first turn throws', async () => {
    let driverCalls = 0;
    const sessionStore = new MemoryStore();
    const sessionId = 'error-sess';

    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel })],
      defaultAgentId: 'a',
      sessionStore,
      defaultModel: stubModel,
    });

    const driver: ChannelDriver = {
      async runAgentTurn() {
        driverCalls += 1;
        if (driverCalls === 1) {
          throw new Error('first turn hard fail');
        }
        return { text: 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: 'x' };
      },
    };

    await expect(runtime.run({ sessionId, input: 'one', driver })).rejects.toThrow('first turn hard fail');

    const second = await runtime.run({ sessionId, input: 'two', driver });
    expect(second.text).toBe('ok');
    expect(driverCalls).toBe(2);
  });
});

describe('H3 FIFO input inbox', () => {
  it('consumePendingUserInput on empty returns empty string without throwing', () => {
    const session = makeTestSession('empty-buffer');
    expect(consumePendingUserInput(session)).toBe('');
    expect(() => consumePendingUserInput(session)).not.toThrow();
  });

  it('dequeues in FIFO order and clears peek/has when drained', () => {
    const session = makeTestSession('fifo');
    setPendingUserInput(session, 'x');
    setPendingUserInput(session, 'y');
    expect(hasPendingUserInput(session)).toBe(true);
    expect(peekPendingUserInput(session)).toBe('x');
    expect(consumePendingUserInput(session)).toBe('x');
    expect(peekPendingUserInput(session)).toBe('y');
    expect(consumePendingUserInput(session)).toBe('y');
    expect(hasPendingUserInput(session)).toBe(false);
    expect(consumePendingUserInput(session)).toBe('');
  });

  it('coerces a legacy string slot into a single-item queue', () => {
    const session = makeTestSession('legacy');
    session.workingMemory['__v2_pendingUserInput'] = 'legacy';
    expect(peekPendingUserInput(session)).toBe('legacy');
    expect(consumePendingUserInput(session)).toBe('legacy');
    expect(hasPendingUserInput(session)).toBe(false);
  });
});
