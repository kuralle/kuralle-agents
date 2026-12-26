import { describe, expect, it } from 'bun:test';
import {
  createRuntime,
  HANDOFF_TO_HUMAN_MESSAGE,
  HELD_FOR_HUMAN_MESSAGE,
} from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent, type AgentConfig } from '../../src/types/agentConfig.js';
import type { ValidateDecision, ValidateInput } from '../../src/capabilities/ValidationCapability.js';
import { createPiiOutputGuard } from '../../src/processors/builtin/piiGuard.js';
import type { EscalationConfig, EscalationOutcome } from '../../src/escalation/types.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const FROM_AGENT = 'मैं आपको एक सहकर्मी से जोड़ रही हूँ।';

/** One turn that ends at a human, then one that arrives while the human holds the conversation. */
async function handOff(options: {
  userMessage?: string;
  escalation?: Omit<EscalationConfig, 'handler'>;
  outcome?: EscalationOutcome;
  guards?: Pick<AgentConfig, 'guardrails' | 'validate'>;
}) {
  const { model } = scriptedStreamModel([
    {
      tools: [
        {
          name: 'transfer_to_agent',
          input: { targetAgentId: 'human', reason: 'hardship', userMessage: options.userMessage },
        },
      ],
    },
  ]);
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Help.', model, handoffs: ['human'], ...options.guards })],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
    escalation:
      options.escalation || options.outcome
        ? {
            summarize: false,
            handler: async () => options.outcome ?? { status: 'queued', queueId: 'q1' },
            ...options.escalation,
          }
        : undefined,
  });
  const read = async (input: string) => {
    const handle = runtime.run({ sessionId: 's', input });
    let text = '';
    for await (const part of handle.events) {
      if (part.type === 'text-delta') text += part.payload.delta;
    }
    await handle;
    return text;
  };
  const handoff = await read('मेरी नौकरी चली गई');
  const saved = (await runtime.getSession('s'))!.messages.at(-1)?.content;
  return { handoff, saved, held: await read('हैलो?') };
}

const validator = (validate: (input: ValidateInput) => ValidateDecision) => ({
  validate: [{ name: 'test-validator', validate: async (input: ValidateInput) => validate(input) }],
});

describe('what the user reads when a human takes over', () => {
  it('sends the message the agent wrote in their language', async () => {
    expect((await handOff({ userMessage: FROM_AGENT })).handoff).toBe(FROM_AGENT);
  });

  it('sends the message of the escalation handler when the agent wrote none', async () => {
    const outcome = { status: 'queued', queueId: 'q1', userMessage: 'टिकट 42 बन गया है।' } as const;
    expect((await handOff({ outcome })).handoff).toBe('टिकट 42 बन गया है।');
  });

  it('uses the configured messages on the handoff and on held turns', async () => {
    const shown = await handOff({
      escalation: {
        handoffMessage: async ({ reason, session }) => `कारण ${reason}, ${session.id}`,
        heldForHumanMessage: ({ runState }) => `रुकिए (${runState.status})`,
      },
    });
    expect(shown).toMatchObject({ handoff: 'कारण hardship, s', held: 'रुकिए (paused)' });
  });

  it('prefers what the agent wrote over the configured text', async () => {
    const escalation = { handoffMessage: 'configured' };
    expect((await handOff({ userMessage: FROM_AGENT, escalation })).handoff).toBe(FROM_AGENT);
  });

  it('never leaves the user in silence', async () => {
    const defaults = { handoff: HANDOFF_TO_HUMAN_MESSAGE, held: HELD_FOR_HUMAN_MESSAGE };
    expect(await handOff({})).toMatchObject(defaults);
    expect(
      await handOff({
        escalation: {
          handoffMessage: () => {
            throw new Error('translation service down');
          },
          heldForHumanMessage: '  ',
        },
      }),
    ).toMatchObject(defaults);
  });
});

describe('output guards on the handoff message the agent wrote', () => {
  const LEAK = 'Your loan is waived. A colleague will call you.';
  const block = validator(() => ({
    decision: 'block',
    confidence: 1,
    rationale: `false promise: ${LEAK}`,
    userFacingMessage: 'I cannot say that.',
  }));

  it('sends and saves the text a guard redacted', async () => {
    const shown = await handOff({
      userMessage: 'A colleague will write to asha@example.com.',
      guards: { guardrails: { output: [createPiiOutputGuard()] } },
    });
    expect(shown.handoff).toStartWith('A colleague will write to ');
    expect(shown.handoff).not.toContain('asha@example.com');
    expect(shown.saved).toBe(shown.handoff);
  });

  it('sends the text a validator rewrote', async () => {
    const guards = validator(() => ({
      decision: 'rewrite',
      confidence: 1,
      rewrittenOutput: 'A colleague will call you.',
      rationale: 'unsupported claim',
    }));
    expect((await handOff({ userMessage: LEAK, guards })).handoff).toBe('A colleague will call you.');
  });

  it('replaces a blocked message with the next text the host wrote', async () => {
    const outcome = { status: 'queued', queueId: 'q1', userMessage: 'Ticket 42 is open.' } as const;
    const escalation = { handoffMessage: 'configured' };
    const ask = { userMessage: LEAK, guards: block };
    expect((await handOff({ ...ask, outcome, escalation })).handoff).toBe('Ticket 42 is open.');
    expect((await handOff({ ...ask, escalation })).handoff).toBe('configured');
    const byDefault = await handOff(ask);
    expect(byDefault.handoff).toBe(HANDOFF_TO_HUMAN_MESSAGE);
    expect(byDefault.saved).toBe(HANDOFF_TO_HUMAN_MESSAGE);
  });

  it('does not send the message or lose the handoff when a guard throws', async () => {
    const guards = validator(() => {
      throw new Error('judge down');
    });
    expect(await handOff({ userMessage: LEAK, guards })).toMatchObject({
      handoff: HANDOFF_TO_HUMAN_MESSAGE,
      held: HELD_FOR_HUMAN_MESSAGE,
    });
  });

  it('does not check text the host wrote', async () => {
    const escalation = { handoffMessage: 'configured' };
    expect((await handOff({ escalation, guards: block })).handoff).toBe('configured');
  });

  it('shows validators the calls of the turn, but not the message as its own evidence', async () => {
    let evidence: ValidateInput['toolCallsMade'] = [];
    const guards = validator((input) => {
      evidence = input.toolCallsMade;
      return { decision: 'continue', confidence: 1 };
    });
    await handOff({ userMessage: LEAK, guards });
    expect(evidence.map((call) => [call.toolName, call.success])).toEqual([['transfer_to_agent', true]]);
    expect(JSON.stringify(evidence)).not.toContain(LEAK);
  });
});
