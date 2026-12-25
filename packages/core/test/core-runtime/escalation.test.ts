import { systemNoteBlocks } from '../../src/runtime/systemNotes.js';
import { describe, expect, it } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { stubModel } from '../core-durable/helpers.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import type { EscalationRequest } from '../../src/escalation/types.js';
import type { StreamPart, TurnHandle } from '../../src/types/stream.js';
import {
  mockV3GenerateResult,
  mockV3StreamResult,
} from '../helpers/mockLanguageModelV3Results.js';

function summaryModel(summary = 'User Jane needs a refund for order #42.') {
  return new MockLanguageModelV3({
    doGenerate: async () => mockV3GenerateResult(summary),
    doStream: async () => mockV3StreamResult(''),
  });
}

async function collectParts(handle: TurnHandle) {
  const parts: StreamPart[] = [];
  for await (const part of handle.events) {
    parts.push(part);
  }
  await handle;
  return parts;
}

describe('escalation loop', () => {
  it('terminal handoff to human builds the request, calls the handler, records and emits', async () => {
    const sessionStore = new MemoryStore();
    const requests: EscalationRequest[] = [];

    const driver: ChannelDriver = {
      async runAgentTurn() {
        return {
          text: '',
          toolResults: [],
          control: { type: 'escalate', reason: 'user asked for a human', category: 'user-request' },
        };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };

    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'help', model: summaryModel() })],
      defaultAgentId: 'a',
      sessionStore,
      escalation: {
        handler: async (request) => {
          requests.push(request);
          return { status: 'queued', queueId: 'q-1', estimatedWaitSec: 60 };
        },
      },
    });

    const handle = runtime.run({
      sessionId: 'esc-sess',
      input: 'I want to talk to a person about order #42',
      userId: 'user-9',
      driver,
    });
    const parts = await collectParts(handle);

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.sessionId).toBe('esc-sess');
    expect(request.userId).toBe('user-9');
    expect(request.reason).toBe('user asked for a human');
    expect(request.category).toBe('user-request');
    expect(request.summary).toBe('User Jane needs a refund for order #42.');
    expect(request.recentMessages.some((m) => m.content.includes('order #42'))).toBe(true);

    const escalationPart = parts.find((part) => part.type === 'escalation');
    expect(escalationPart).toBeDefined();
    if (escalationPart?.type === 'escalation') {
      expect(escalationPart.payload.outcome).toBe('queued');
      expect(escalationPart.payload.summary).toContain('refund');
    }

    const session = await sessionStore.get('esc-sess');
    expect(session?.metadata?.lastEscalation?.handlerOutcome).toBe('queued');
    expect(session?.metadata?.lastEscalation?.reason).toBe('user-request');

    const runStore = new SessionRunStore(sessionStore, 'esc-sess');
    const runState = await runStore.getRunState('esc-sess');
    expect(runState?.status).toBe('paused');
  });

  it('handler errors become a failed outcome without killing the turn', async () => {
    const sessionStore = new MemoryStore();
    const driver: ChannelDriver = {
      async runAgentTurn() {
        return { text: '', toolResults: [], control: { type: 'escalate', reason: 'boom path' } };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };

    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'help', model: summaryModel() })],
      defaultAgentId: 'a',
      sessionStore,
      escalation: {
        handler: async () => {
          throw new Error('queue service down');
        },
      },
    });

    const handle = runtime.run({ sessionId: 'esc-fail', input: 'help', driver });
    const parts = await collectParts(handle);

    const escalationPart = parts.find((part) => part.type === 'escalation');
    expect(escalationPart).toBeDefined();
    if (escalationPart?.type === 'escalation') {
      expect(escalationPart.payload.outcome).toBe('failed');
    }
    const session = await sessionStore.get('esc-fail');
    expect(session?.metadata?.lastEscalation?.handlerOutcome).toBe('failed');
  });

  it('no escalation config → terminal handoff behaves exactly as before', async () => {
    const sessionStore = new MemoryStore();
    const driver: ChannelDriver = {
      async runAgentTurn() {
        return { text: '', toolResults: [], control: { type: 'escalate', reason: 'r' } };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'help', model: stubModel })],
      defaultAgentId: 'a',
      sessionStore,
    });

    const handle = runtime.run({ sessionId: 'no-esc', input: 'x', driver });
    const parts = await collectParts(handle);
    expect(parts.find((part) => part.type === 'escalation')).toBeUndefined();
    expect(parts.find((part) => part.type === 'handoff')).toBeDefined();
  });

  it('resumeFromEscalation appends the resolution note and clears parked state', async () => {
    const sessionStore = new MemoryStore();
    const driver: ChannelDriver = {
      async runAgentTurn() {
        return { text: '', toolResults: [], control: { type: 'escalate', reason: 'needs human' } };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };

    const runtime = createRuntime({
      agents: [defineAgent({ id: 'a', instructions: 'help', model: summaryModel() })],
      defaultAgentId: 'a',
      sessionStore,
      escalation: { handler: async () => ({ status: 'queued', queueId: 'q' }) },
    });

    await runtime.run({ sessionId: 'resume-sess', input: 'start', driver });

    await runtime.resumeFromEscalation('resume-sess', {
      resolutionSummary: 'Refund of $20 issued for order #42.',
    });

    const runStore = new SessionRunStore(sessionStore, 'resume-sess');
    const runState = await runStore.getRunState('resume-sess');
    expect(runState?.status).toBe('idle');
    expect(runState?.waitingFor).toBeUndefined();
    expect(runState?.state.__escalationNotified).toBeUndefined();

    const notes = systemNoteBlocks(runState!).join('\n');
    expect(notes).toContain('human agent handled');
    expect(notes).toContain('Refund of $20 issued for order #42.');
    expect(runState?.messages.some((m) => m.role === 'system')).toBe(false);
    expect(runState?.state.__systemNotes).toBeDefined();
  });
});
