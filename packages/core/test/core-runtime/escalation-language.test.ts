import { describe, expect, it } from 'bun:test';
import {
  createRuntime,
  HANDOFF_TO_HUMAN_MESSAGE,
  HELD_FOR_HUMAN_MESSAGE,
} from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { EscalationConfig, EscalationOutcome } from '../../src/escalation/types.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const FROM_AGENT = 'मैं आपको एक सहकर्मी से जोड़ रही हूँ।';

/** One turn that ends at a human, then one that arrives while the human holds the conversation. */
async function handOff(options: {
  userMessage?: string;
  escalation?: Omit<EscalationConfig, 'handler'>;
  outcome?: EscalationOutcome;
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
    agents: [defineAgent({ id: 'agent', instructions: 'Help.', model, handoffs: ['human'] })],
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
  return { handoff: await read('मेरी नौकरी चली गई'), held: await read('हैलो?') };
}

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
    expect(shown).toEqual({ handoff: 'कारण hardship, s', held: 'रुकिए (paused)' });
  });

  it('prefers what the agent wrote over the configured text', async () => {
    const escalation = { handoffMessage: 'configured' };
    expect((await handOff({ userMessage: FROM_AGENT, escalation })).handoff).toBe(FROM_AGENT);
  });

  it('never leaves the user in silence', async () => {
    const defaults = { handoff: HANDOFF_TO_HUMAN_MESSAGE, held: HELD_FOR_HUMAN_MESSAGE };
    expect(await handOff({})).toEqual(defaults);
    expect(
      await handOff({
        escalation: {
          handoffMessage: () => {
            throw new Error('translation service down');
          },
          heldForHumanMessage: '  ',
        },
      }),
    ).toEqual(defaults);
  });
});
