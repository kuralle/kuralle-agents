import { describe, expect, test } from 'bun:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  createGroundingValidator,
  createProcedureClaimValidator,
  createRuntime,
  defineAgent,
  defineProcedure,
  MemoryStore,
  PROCEDURES_STATE_KEY,
  projectProceduresPrompt,
} from '../../src/index.js';
import type { ValidateInput } from '../../src/capabilities/ValidationCapability.js';
import {
  mockV3FailingSummarizerModel,
  mockV3GenerateObjectModel,
} from '../helpers/mockLanguageModelV3Results.js';
import { createMockSession } from '../../src/testing/mocks.js';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const stop = { unified: 'stop' as const, raw: undefined };
const toolCallsFinish = { unified: 'tool-calls' as const, raw: undefined };

function stream<T>(chunks: T[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) };
}

function makePromiseProcedure(onRecord: (state: { amount: number; date: string }) => void) {
  return defineProcedure<{ amount: number; date: string }>({
    id: 'promise_to_pay',
    description: 'Record a customer promise to pay an amount on a date.',
    stateSchema: z.object({
      amount: z.number().positive(),
      date: z.string().min(1),
    }),
    instructions: 'Collect amount and date, read them back for confirmation, then call promise_to_pay__record.',
    actions: {
      record: {
        description: 'Save the confirmed promise to pay.',
        requiresConfirmation: true,
        effect: 'non_idempotent_write',
        completesProcedure: true,
        execute: async ({ state }) => {
          onRecord(state);
          return { ok: true, promiseId: 'P-101' };
        },
      },
    },
  });
}

describe('procedure false-completion guard & prompt clarity', () => {
  test('reproduces the Turn-1-refusal -> Turn-2-skipped-call hallucination and catches it before replying', async () => {
    const recorded: Array<{ amount: number; date: string }> = [];
    const procedure = makePromiseProcedure((s) => recorded.push(s));

    const seenVolatilePrompts: string[] = [];
    let stepIdx = 0;
    const steps: Array<{
      tools?: Array<{ name: string; input: Record<string, unknown> }>;
      text?: string;
    }> = [
      // Turn 1: user gives details -> model calls record prematurely -> guard refuses -> asks confirm
      { tools: [{ name: 'promise_to_pay__record', input: { amount: 5000, date: 'Friday' } }] },
      { text: 'You want to promise 5000 on Friday. Shall I record this?' },

      // Turn 2: user says "yes" -> model hallucinates completion WITHOUT calling promise_to_pay__record!
      { text: 'Your promise is recorded.' },

      // Turn 3: user replies again -> model finally calls promise_to_pay__record -> succeeds!
      { tools: [{ name: 'promise_to_pay__record', input: {} }] },
      { text: 'Done — promise P-101 is recorded.' },
    ];

    const mainModel = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const sysMessages = prompt.filter((m) => m.role === 'system').map((m) => String(m.content));
        seenVolatilePrompts.push(sysMessages.slice(1).join('\n'));
        const step = steps[stepIdx++];
        if (!step) throw new Error(`Unexpected model step #${stepIdx}`);
        if (step.tools?.length) {
          return stream([
            ...step.tools.map((c) => ({
              type: 'tool-call' as const,
              toolCallId: `tc_${stepIdx}_${c.name}`,
              toolName: c.name,
              input: JSON.stringify(c.input),
            })),
            { type: 'finish' as const, finishReason: toolCallsFinish, usage },
          ]);
        }
        return stream([
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: step.text ?? '' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: stop, usage },
        ]);
      },
    });

    let judgeCalls = 0;
    const judgeModel = mockV3GenerateObjectModel(async (options) => {
      judgeCalls += 1;
      const promptText = options.promptText ?? '';
      if (promptText.includes('Your promise is recorded.')) {
        return {
          object: {
            claims: [{ procedureId: 'promise_to_pay', quote: 'Your promise is recorded.' }],
            rewrittenOutput: 'I have not recorded your promise yet — please confirm if I should save it now.',
          },
        };
      }
      return { object: { claims: [], rewrittenOutput: null } };
    });

    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: 'collections',
          instructions: 'Help customers set up a promise to pay.',
          model: mainModel,
          procedures: [procedure],
          validate: [
            createProcedureClaimValidator({
              model: judgeModel,
              procedures: [procedure],
            }),
          ],
        }),
      ],
      defaultAgentId: 'collections',
      sessionStore: new MemoryStore(),
      confirmationCheck: async () => true,
    });

    const sessionId = 'ptp-hallucination-1';

    // Turn 1: blocked call asks for confirmation; judge sees no false completion claim.
    const t1 = await runtime.run({ sessionId, input: 'I can pay 5000 on Friday' });
    expect(recorded).toHaveLength(0);
    expect(t1.text).toContain('Shall I record');
    expect(judgeCalls).toBe(1);

    // Turn 2: volatile prompt explicitly marks action READY — NOT EXECUTED YET;
    // model hallucinates "Your promise is recorded." without calling the tool -> validator rewrites it!
    const t2 = await runtime.run({ sessionId, input: 'yes' });
    expect(recorded).toHaveLength(0);
    expect(seenVolatilePrompts[2]).toContain('READY — NOT EXECUTED YET');
    expect(seenVolatilePrompts[2]).toContain('Executed Actions: []');
    expect(t2.text).toBe('I have not recorded your promise yet — please confirm if I should save it now.');
    expect(judgeCalls).toBe(2);

    // Turn 3: model calls promise_to_pay__record -> executes cleanly -> judge is SKIPPED (0 extra calls)!
    const t3 = await runtime.run({ sessionId, input: 'yes, save it' });
    expect(recorded).toEqual([{ amount: 5000, date: 'Friday' }]);
    expect(t3.text).toBe('Done — promise P-101 is recorded.');
    expect(judgeCalls).toBe(2);
  });

  test('createProcedureClaimValidator skips judge when idle, verifies verbatim quotes, and fails closed by default', async () => {
    const proc = makePromiseProcedure(() => {});
    let judgeCalls = 0;

    const validator = createProcedureClaimValidator({
      model: mockV3GenerateObjectModel(async () => {
        judgeCalls += 1;
        return {
          object: {
            // Hallucinated quote not present in assistantOutput -> must be ignored!
            claims: [{ procedureId: 'promise_to_pay', quote: 'NOT IN REPLY' }],
            rewrittenOutput: 'rewritten',
          },
        };
      }),
      procedures: [proc],
    });

    const baseInput = (overrides: Partial<ValidateInput> = {}): ValidateInput => ({
      session: createMockSession({ id: 's1' }),
      userMessage: 'hi',
      assistantOutput: 'Hello! How can I help?',
      toolCallsMade: [],
      knowledgeCitations: [],
      state: {},
      ...overrides,
    });

    // No active procedure -> 0 judge calls
    expect((await validator.validate(baseInput())).decision).toBe('continue');
    expect(judgeCalls).toBe(0);

    // Active waiting procedure, but judge hallucinated a quote not in reply -> continue
    const waitingState = {
      [PROCEDURES_STATE_KEY]: {
        promise_to_pay: {
          id: 'promise_to_pay',
          values: { amount: 5000, date: 'Friday' },
          stateHash: 'abcd1234',
          lastModifiedTurn: 1,
          summaryShownForHash: 'abcd1234',
          executedActions: [],
          completed: false,
        },
      },
    };
    expect(
      (await validator.validate(baseInput({ state: waitingState, assistantOutput: 'Can you confirm?' }))).decision,
    ).toBe('continue');
    expect(judgeCalls).toBe(1);

    // Failing judge blocks by default (failClosed: true) while procedure is waiting
    const failingValidator = createProcedureClaimValidator({
      model: mockV3FailingSummarizerModel('judge offline'),
      procedures: [proc],
    });
    const blocked = await failingValidator.validate(
      baseInput({ state: waitingState, assistantOutput: 'Your promise is recorded.' }),
    );
    expect(blocked.decision).toBe('block');

    // Custom deterministic onFalseClaim overrides LLM rewrite
    const customValidator = createProcedureClaimValidator({
      model: mockV3GenerateObjectModel(async () => ({
        object: {
          claims: [{ procedureId: 'promise_to_pay', quote: 'recorded' }],
          rewrittenOutput: 'LLM rewrite ignored',
        },
      })),
      procedures: [proc],
      onFalseClaim: () => ({
        decision: 'rewrite',
        confidence: 1,
        rewrittenOutput: 'Canned safe copy.',
        rationale: 'deterministic fallback',
      }),
    });
    const rewritten = await customValidator.validate(
      baseInput({ state: waitingState, assistantOutput: 'Your promise is recorded.' }),
    );
    expect(rewritten).toMatchObject({
      decision: 'rewrite',
      rewrittenOutput: 'Canned safe copy.',
    });
  });

  test('createGroundingValidator sees __procedures, flags blocked tool calls, and supports failClosed', async () => {
    let seenPrompt = '';
    const validator = createGroundingValidator({
      model: mockV3GenerateObjectModel(async (options) => {
        seenPrompt = options.promptText ?? '';
        return {
          object: {
            verdict: 'ungrounded',
            rewrittenOutput: 'I have not recorded it yet — shall I save it?',
            rationale: 'procedure still in progress',
            confidence: 0.95,
          },
        };
      }),
    });

    const decision = await validator.validate({
      session: createMockSession({ id: 's2' }),
      userMessage: 'yes',
      assistantOutput: 'Your promise is recorded.',
      toolCallsMade: [
        {
          toolCallId: 'tc1',
          toolName: 'promise_to_pay__record',
          args: { amount: 5000 },
          result: { ok: false, blocked: true, executed: false, reason: 'Confirmation required' },
          success: true,
          timestamp: Date.now(),
        },
      ],
      knowledgeCitations: [],
      state: {
        __harnessTurn: 2,
        [PROCEDURES_STATE_KEY]: {
          promise_to_pay: {
            id: 'promise_to_pay',
            values: { amount: 5000, date: 'Friday' },
            stateHash: 'abcd1234',
            lastModifiedTurn: 1,
            executedActions: [],
            completed: false,
          },
        },
      },
    });

    expect(decision.decision).toBe('rewrite');
    expect(seenPrompt).toContain('Procedures (authoritative execution status)');
    expect(seenPrompt).toContain('promise_to_pay: IN PROGRESS — NOT COMPLETED');
    expect(seenPrompt).toContain('BLOCKED / NOT EXECUTED');
    expect(seenPrompt).not.toContain('__harnessTurn');

    // failClosed: true blocks on judge outage
    const strictValidator = createGroundingValidator({
      model: mockV3FailingSummarizerModel('judge down'),
      failClosed: true,
    });
    const strictDecision = await strictValidator.validate({
      session: createMockSession({ id: 's2' }),
      userMessage: 'yes',
      assistantOutput: 'Recorded.',
      toolCallsMade: [],
      knowledgeCitations: [],
      state: {},
    });
    expect(strictDecision.decision).toBe('block');
  });

  test('projectProceduresPrompt marks blocked vs ready-unexecuted actions explicitly', () => {
    const proc = makePromiseProcedure(() => {});
    const runState: Record<string, unknown> = {
      __harnessTurn: 2,
      [PROCEDURES_STATE_KEY]: {
        promise_to_pay: {
          id: 'promise_to_pay',
          values: { amount: 5000, date: 'Friday' },
          stateHash: 'abcd1234',
          lastModifiedTurn: 1,
          summaryShownForHash: 'abcd1234',
          executedActions: [],
          completed: false,
        },
      },
    };
    const prompt = projectProceduresPrompt([proc], runState)!;
    expect(prompt).toContain('promise_to_pay__record: READY — NOT EXECUTED YET');
    expect(prompt).toContain('Executed Actions: []');
  });
});
