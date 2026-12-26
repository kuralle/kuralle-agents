import { describe, expect, it } from 'bun:test';
import { createRuntime, HANDOFF_TO_HUMAN_MESSAGE } from '../../src/runtime/Runtime.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { ValidateDecision } from '../../src/capabilities/ValidationCapability.js';
import type { EscalationConfig, EscalationOutcome } from '../../src/escalation/types.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 's';
const ASK = 'Please waive my penalty.';
const DRAFT = 'Your penalty is waived.';
const TOLD = 'A colleague will check the penalty with you.';
const RATIONALE = 'internal: unsupported waiver claim';

const escalate = (userFacingMessage?: string): ValidateDecision => ({
  decision: 'escalate',
  confidence: 0.1,
  rationale: RATIONALE,
  userFacingMessage,
});

/** An agent whose validator rejects `DRAFT` with `decision` and accepts everything else. */
function setup(options: {
  decision: ValidateDecision;
  granularity?: 'sentence' | 'turn';
  handoffs?: string[];
  outcome?: EscalationOutcome;
  escalation?: Omit<EscalationConfig, 'handler'>;
  steps?: ScriptedStep[];
}) {
  const { model, calls } = scriptedStreamModel(options.steps ?? [{ text: DRAFT }]);
  const sessionStore = new MemoryStore();
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model,
        handoffs: options.handoffs,
        validate: [
          {
            name: 'claims',
            streamGranularity: options.granularity,
            validate: async ({ assistantOutput }) =>
              assistantOutput === DRAFT ? options.decision : { decision: 'continue', confidence: 1 },
          },
        ],
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore,
    escalation: {
      summarize: false,
      handler: async () => options.outcome ?? { status: 'queued', queueId: 'q1' },
      ...options.escalation,
    },
  });
  const say = async (input: string, idempotencyKey?: string) => {
    const handle = runtime.run({ sessionId: SESSION, input, idempotencyKey });
    const shown: string[] = [];
    for await (const part of handle.events) {
      if (part.type === 'text-delta') shown.push(part.payload.delta);
    }
    return { shown, text: (await handle).text };
  };
  const savedRun = async () => (await new SessionRunStore(sessionStore, SESSION).getRunState(SESSION))!;
  return { runtime, calls, say, savedRun };
}

describe('a validator that escalates with a message for the customer', () => {
  it.each([
    ['turn', undefined],
    ['turn', ['human']],
    ['sentence', undefined],
  ] as const)('sends it once, saves it and returns it (%s checks, handoffs %p)', async (granularity, handoffs) => {
    const { say, savedRun } = setup({
      decision: escalate(TOLD),
      granularity,
      handoffs: handoffs ? [...handoffs] : undefined,
    });
    expect(await say(ASK)).toEqual({ shown: [TOLD], text: TOLD });
    const run = await savedRun();
    expect(run.status).toBe('paused');
    expect(run.messages).toEqual([
      { role: 'user', content: ASK },
      { role: 'assistant', content: TOLD },
    ]);
  });

  it('leaves the request answered when the agent resumes', async () => {
    const { runtime, calls, say, savedRun } = setup({
      decision: escalate(TOLD),
      steps: [{ text: DRAFT }, { text: 'You are welcome.' }],
    });
    await say(ASK);
    await runtime.resumeFromEscalation(SESSION, { resolutionSummary: 'Penalty explained.' });
    expect((await savedRun()).messages.at(-1)).toEqual({ role: 'assistant', content: TOLD });

    expect((await say('Thanks')).text).toBe('You are welcome.');
    expect(calls[1]?.prompt).toContain(TOLD);
    expect((await savedRun()).status).toBe('idle');
  });

  it('gives a retry of the same delivery the message', async () => {
    const { calls, say } = setup({ decision: escalate(TOLD) });
    await say(ASK, 'wamid-1');
    expect((await say(ASK, 'wamid-1')).text).toBe(TOLD);
    expect(calls).toHaveLength(1);
  });

  it('keeps it together with the message of the escalation handler', async () => {
    const { say, savedRun } = setup({
      decision: escalate(TOLD),
      outcome: { status: 'queued', queueId: 'q1', userMessage: 'Ticket 42 is open.' },
    });
    const { shown, text } = await say(ASK);
    expect(shown).toEqual([TOLD, 'Ticket 42 is open.']);
    expect(text).toBe(`${TOLD}\n\nTicket 42 is open.`);
    expect((await savedRun()).messages).toHaveLength(2);
  });
});

describe('a validator that escalates without a message for the customer', () => {
  it.each([
    [
      'the escalation handler',
      { outcome: { status: 'queued', queueId: 'q1', userMessage: 'Ticket 42 is open.' } },
      'Ticket 42 is open.',
    ],
    ['the configured text', { escalation: { handoffMessage: 'A colleague will call.' } }, 'A colleague will call.'],
    ['the default', {}, HANDOFF_TO_HUMAN_MESSAGE],
  ] as const)('sends and saves the message of %s, never the rationale', async (_from, host, expected) => {
    const { say, savedRun } = setup({ decision: escalate(), ...host });
    expect(await say(ASK)).toEqual({ shown: [expected], text: expected });
    expect((await savedRun()).messages.at(-1)).toEqual({ role: 'assistant', content: expected });
  });
});

it('saves and returns the message of a validator that blocks', async () => {
  const { say, savedRun } = setup({
    decision: { decision: 'block', confidence: 0, rationale: RATIONALE, userFacingMessage: 'I cannot confirm that.' },
  });
  expect(await say(ASK)).toEqual({ shown: ['I cannot confirm that.'], text: 'I cannot confirm that.' });
  expect((await savedRun()).messages.at(-1)).toEqual({ role: 'assistant', content: 'I cannot confirm that.' });
});
