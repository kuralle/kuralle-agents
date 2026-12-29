import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { openShop } from './agent.js';

type Step = { say: string } | { call: string; with: object };

/** A model that follows a script, so the test is about our rules and not about the model. */
function scripted(steps: Step[]) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  };
  const finish = (unified: 'stop' | 'tool-calls') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: undefined },
    usage,
  });
  return new MockLanguageModelV4({
    // Kuralle asks the model whether the customer's reply agrees to the booking. Here it always does.
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ literal: 'Yes', besidesYes: 'none', verdict: 'agrees' }) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    }),
    doStream: async () => {
      const step = steps.shift();
      if (!step) throw new Error('The script has ended.');
      const id = crypto.randomUUID();
      if ('call' in step) {
        const call = { type: 'tool-call' as const, toolCallId: id, toolName: step.call, input: JSON.stringify(step.with) };
        return { stream: simulateReadableStream({ chunks: [call, finish('tool-calls')] }) };
      }
      const start = { type: 'text-start' as const, id };
      const text = { type: 'text-delta' as const, id, delta: step.say };
      const end = { type: 'text-end' as const, id };
      return { stream: simulateReadableStream({ chunks: [start, text, end, finish('stop')] }) };
    },
  });
}

const details = { customer: 'Asha', problem: 'Squealing brakes', slot: 'friday 11:00' };

test('nothing is booked until the customer has answered', async () => {
  const { diary, runtime } = openShop(
    scripted([
      { call: 'repair_booking__book', with: details }, // Too early.
      { say: 'Friday at 11 for squealing brakes. Shall I book it?' },
      { call: 'repair_booking__book', with: {} },
      { say: 'Booked!' },
    ]),
  );

  await runtime.runOnce({ sessionId: 's1', input: 'Asha here, brakes squeal, Friday at 11' });
  assert.equal(diary.get('friday 11:00'), null);

  await runtime.runOnce({ sessionId: 's1', input: 'Yes' });
  assert.equal(diary.get('friday 11:00')?.customer, 'Asha');
});

test('a slot that is taken cannot be booked', async () => {
  const { diary, runtime } = openShop(
    scripted([
      { call: 'repair_booking__book', with: { ...details, slot: 'thursday 10:00' } },
      { say: 'That slot is taken. Would Friday at 11 work?' },
    ]),
  );

  await runtime.runOnce({ sessionId: 's2', input: 'Asha here, brakes squeal, Thursday at 10' });
  assert.equal(diary.get('thursday 10:00')?.customer, 'Meera');
});
