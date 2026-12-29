import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import type { LanguageModel } from 'ai';
import { OutreachService } from '../src/service.js';
import { SqliteLendingBackend } from '../src/sqlite.js';
import type { Clock } from '../src/types.js';

export const IST_1000 = new Date('2027-01-15T04:30:00.000Z');
export const IST_0759 = new Date('2027-01-15T02:29:00.000Z');
export const IST_0800 = new Date('2027-01-15T02:30:00.000Z');
export const IST_1859 = new Date('2027-01-15T13:29:00.000Z');
export const IST_1900 = new Date('2027-01-15T13:30:00.000Z');
export const IST_1230 = new Date('2027-01-15T07:00:00.000Z');

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

export type ScriptStep = { tool: string; input: object } | { text: string } | { fail: string };

const CLAIMS = ['promise_recorded', 'enquiry_submitted', 'colleague_or_case', 'contact_stopped', 'later_update'];

export function scriptedModel(steps: ScriptStep[], captured: unknown[] = []) {
  let index = 0;
  return new MockLanguageModelV3({
    // Reads replies for src/truth.ts. A scripted reply marks its claims, as in "[promise_recorded] Done."
    doGenerate: async (options) => {
      const prompt = JSON.stringify(options.prompt);
      const answer = (value: object) => ({ type: 'text' as const, text: JSON.stringify(value) });
      // Kuralle's own check: does the customer's reply agree to the action? Scripts only act after a yes.
      const confirms = JSON.stringify(options.responseFormat).includes('does_not_agree');
      if (!confirms && prompt.includes('CHECK FAILS')) throw new Error('check unavailable');
      return {
        content: [
          confirms
            ? answer({ literal: 'Yes', besidesYes: 'none', verdict: 'agrees' })
            : answer({ language: 'hinglish', claims: CLAIMS.filter((item) => prompt.includes(`[${item}]`)).map((item) => ({ quote: `[${item}]`, claim: item })) }),
        ],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      };
    },
    doStream: async (options) => {
      captured.push(options);
      const step = steps[index++];
      if (!step) throw new Error('The model was called more often than scripted');
      if ('fail' in step) throw new Error(step.fail);
      const stream =
        'tool' in step
          ? simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                {
                  type: 'tool-call' as const,
                  toolCallId: `call-${index}`,
                  toolName: step.tool,
                  input: JSON.stringify(step.input),
                },
                {
                  type: 'finish' as const,
                  finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' },
                  usage,
                },
              ],
            })
          : simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: step.text },
                { type: 'text-end' as const, id: 't' },
                {
                  type: 'finish' as const,
                  finishReason: { unified: 'stop' as const, raw: undefined },
                  usage,
                },
              ],
            });
      return { stream };
    },
  });
}

/** Everything the model was sent on one call: prompt and tool definitions. */
export function modelSaw(captured: unknown[], call: number): string {
  const options = captured.at(call) as { prompt: unknown; tools?: unknown };
  return JSON.stringify([options.prompt, options.tools]);
}

export function mutableClock(initial: Date = IST_1000): { clock: Clock; set: (next: Date) => void; now: () => Date } {
  let current = initial;
  return {
    clock: () => current,
    set: (next) => {
      current = next;
    },
    now: () => current,
  };
}

export function makeService(options: {
  model?: LanguageModel;
  steps?: ScriptStep[];
  captured?: unknown[];
  clock?: Clock;
  path?: string;
}) {
  const clock = options.clock ?? (() => IST_1000);
  const captured = options.captured ?? [];
  const model = options.model ?? scriptedModel(options.steps ?? [{ text: 'Hello.' }], captured);
  const backend = new SqliteLendingBackend(options.path ?? ':memory:', clock);
  const service = new OutreachService({ backend, model, clock });
  return { backend, service, clock, captured, model };
}

/** The steps that confirm a demo customer's identity. The account agent answers next. */
export function verifyStep(person: { yearOfBirth: number; last4: string }): ScriptStep {
  return { tool: 'verify_identity', input: { yearOfBirth: person.yearOfBirth, accountLast4: person.last4 } };
}

export async function toolResults(
  backend: SqliteLendingBackend,
  conversationId: string,
  toolName: string,
): Promise<Array<Record<string, unknown>>> {
  return (await backend.listToolActions(conversationId))
    .filter((action) => action.toolName === toolName)
    .map((action) => JSON.parse(action.resultJson) as Record<string, unknown>);
}

export async function conversationIdFor(
  backend: SqliteLendingBackend,
  customerId: string,
): Promise<string> {
  const conversations = await backend.listConversations();
  const found =
    conversations.find((conversation) => conversation.customerId === customerId && conversation.status === 'open') ??
    conversations.find((conversation) => conversation.customerId === customerId);
  if (!found) throw new Error(`No conversation for ${customerId}`);
  return found.id;
}

/** Words that would tell a stranger about a debt. Checked against text WE write, never the customer's. */
export const DEBT_WORDS = [
  'loan', 'overdue', 'outstanding', 'instalment', 'installment', 'emi ', 'repay', 'promise', 'amount due',
  'waiver', 'settlement', '₹', 'rupee', 'ऋण', 'लोन', 'बकाया', 'किस्त', 'उधार', 'देय',
];
