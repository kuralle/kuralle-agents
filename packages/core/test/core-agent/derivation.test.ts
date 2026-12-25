import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { defineAgent } from '../../src/types/agentConfig.js';
import { defineProcedure } from '../../src/harness/procedure.js';
import { hostLoop } from '../../src/runtime/hostLoop.js';
import {
  deriveAgentShape,
  hasLocalAnsweringSurface,
} from '../../src/runtime/deriveAgent.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { setupDurableHarness, stubModel } from '../core-durable/helpers.js';
import type { HostGuardVerdict } from '../../src/runtime/select.js';

describe('deriveAgentShape', () => {
  it('routes-only agent is a pure dispatcher', () => {
    const agent = defineAgent({
      id: 'router',
      routes: [{ agent: 'billing', when: 'billing' }],
      model: stubModel,
    });
    const shape = deriveAgentShape(agent);
    expect(shape.isPureDispatcher).toBe(true);
    expect(shape.isAnsweringAgent).toBe(false);
    expect(hasLocalAnsweringSurface(agent)).toBe(false);
  });

  it('routes plus tools is an answering agent', () => {
    const agent = defineAgent({
      id: 'router-tools',
      routes: [{ agent: 'billing', when: 'billing' }],
      tools: {
        echo: {
          name: 'echo',
          description: 'echo',
          input: { parse: () => ({}) },
          execute: async () => ({}),
        } as never,
      },
      model: stubModel,
    });
    const shape = deriveAgentShape(agent);
    expect(shape.isAnsweringAgent).toBe(true);
    expect(shape.isPureDispatcher).toBe(false);
  });

  it('procedures without instructions is an answering agent', () => {
    const proc = defineProcedure({
      id: 'faq',
      description: 'FAQ',
      stateSchema: z.object({ topic: z.string().optional() }),
      instructions: 'Answer FAQs.',
      actions: {},
    });
    const agent = defineAgent({ id: 'proc-agent', procedures: [proc], model: stubModel });
    expect(deriveAgentShape(agent).isAnsweringAgent).toBe(true);
  });

  it('generated fallback instructions do not count as answering surface', () => {
    const agent = defineAgent({
      id: 'routes-only',
      routes: [{ agent: 'x', when: 'y' }],
      model: stubModel,
    });
    expect(hasLocalAnsweringSurface(agent)).toBe(false);
  });

  it('whitespace instructions do not count', () => {
    const agent = defineAgent({
      id: 'ws',
      instructions: '   ',
      routes: [{ agent: 'x', when: 'y' }],
      model: stubModel,
    });
    expect(hasLocalAnsweringSurface(agent)).toBe(false);
  });
});

describe('defineAgent derivation by field presence', () => {
  it('instructions-only agent runs free conversation', async () => {
    const agent = defineAgent({
      id: 'free',
      instructions: 'Say hi briefly',
      model: stubModel,
    });

    expect(deriveAgentShape(agent).isAnsweringAgent).toBe(true);

    let agentTurns = 0;
    const driver = {
      outputCapability: 'kuralle-controlled-text' as const,
      async runAgentTurn() {
        agentTurns += 1;
        return { text: 'hello', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message' as const, input: 'next' };
      },
    };

    const { session, runStore, runState } = await setupDurableHarness('deriv-free', 'deriv-free');
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: stubModel,
      emit: () => {},
    });

    await hostLoop({ agent, run: runState, driver, ctx });
    expect(agentTurns).toBe(1);
  });

  it('agent with procedures reports procedures precedence', () => {
    const proc = defineProcedure({
      id: 'faq',
      description: 'Answer FAQs',
      stateSchema: z.object({ topic: z.string().optional() }),
      instructions: 'Answer FAQs.',
      actions: {},
    });

    const agent = defineAgent({
      id: 'proc-agent',
      instructions: 'Help',
      procedures: [proc],
      model: stubModel,
    });

    expect(deriveAgentShape(agent).hasLocalProcedure).toBe(true);
    expect(deriveAgentShape(agent).isAnsweringAgent).toBe(true);
  });

  it('pure dispatcher never calls runAgentTurn', async () => {
    const agent = defineAgent({
      id: 'router',
      routes: [{ agent: 'billing', when: 'billing questions' }],
      model: stubModel,
    });

    expect(deriveAgentShape(agent).isPureDispatcher).toBe(true);

    let agentTurns = 0;
    const driver = {
      outputCapability: 'kuralle-controlled-text' as const,
      async runAgentTurn() {
        agentTurns += 1;
        return { text: 'nope', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message' as const, input: 'x' };
      },
    };

    const classify = async (): Promise<HostGuardVerdict> => ({
      action: 'transfer',
      targetAgentId: 'billing',
      reason: 'billing',
    });

    const { session, runStore, runState } = await setupDurableHarness('deriv-route', 'deriv-route');
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: stubModel,
      emit: () => {},
    });

    const result = await hostLoop({ agent, run: runState, driver, ctx, classify });
    expect(result).toEqual({ kind: 'handoff', to: 'billing', reason: 'billing' });
    expect(agentTurns).toBe(0);
  });
});
