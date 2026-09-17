import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { mayCheckDigression } from '../../src/types/input.js';
import type { InputEnvelope } from '../../src/types/input.js';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { collect, defineFlow } from '../../src/types/flow.js';
import { runFlow } from '../../src/flow/runFlow.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { openRun } from '../../src/runtime/openRun.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { consumePendingUserInput } from '../../src/runtime/channels/inputBuffer.js';
import { stubModel } from '../core-durable/helpers.js';
import {
  mockV3GenerateObjectModel,
  mockV3ReplyModel,
} from '../helpers/mockLanguageModelV3Results.js';

const FLOW = 'intake';
const OTHER = 'billing-intake';

/**
 * Blueprint §4.3, every row. These assert the gate directly rather than through
 * `runFlow`, so a row cannot silently lose coverage when the surrounding engine
 * changes shape — and so the two rows that have no production emitter yet
 * (`flow_resume` / `answers`) are still pinned to the behaviour they must have
 * when openRun starts emitting them.
 */
describe('mayCheckDigression — input provenance (blueprint §4.3)', () => {
  const noProgress = false;

  it('router enters flow from conversation: never digresses', () => {
    const input: InputEnvelope = {
      origin: 'conversation_turn',
      flowRelation: { kind: 'starts', flowId: FLOW },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });

  it("kind:'flow' run with initial input: never digresses", () => {
    const input: InputEnvelope = {
      origin: 'flow_start',
      flowRelation: { kind: 'starts', flowId: FLOW },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });

  it('user answers a suspended collect: never digresses', () => {
    const input: InputEnvelope = {
      origin: 'flow_resume',
      flowRelation: { kind: 'answers', flowId: FLOW, nodeId: 'ask' },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });

  it('user corrects a collected field: extraction advanced, so never digresses', () => {
    const input: InputEnvelope = {
      origin: 'conversation_turn',
      flowRelation: { kind: 'in_flow_turn', flowId: FLOW },
    };
    expect(mayCheckDigression(input, FLOW, true)).toBe(false);
  });

  it('unrelated question mid-collect with no extraction progress: MAY digress', () => {
    const input: InputEnvelope = {
      origin: 'conversation_turn',
      flowRelation: { kind: 'in_flow_turn', flowId: FLOW },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(true);
  });

  it('scheduled wake: cannot be classified as a user digression', () => {
    const input: InputEnvelope = {
      origin: 'scheduled_wake',
      flowRelation: { kind: 'none' },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });

  it('signal delivery and recovery are likewise never user digressions', () => {
    for (const origin of ['signal', 'recovery'] as const) {
      expect(
        mayCheckDigression({ origin, flowRelation: { kind: 'none' } }, FLOW, noProgress),
      ).toBe(false);
    }
  });

  it('an in_flow_turn for a DIFFERENT flow does not license leaving this one', () => {
    const input: InputEnvelope = {
      origin: 'conversation_turn',
      flowRelation: { kind: 'in_flow_turn', flowId: OTHER },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });

  it('no envelope means no digression: absent provenance is not evidence of an aside', () => {
    expect(mayCheckDigression(undefined, FLOW, noProgress)).toBe(false);
  });

  it('relation none (conversation turn, no active flow at accept time) never digresses', () => {
    const input: InputEnvelope = {
      origin: 'conversation_turn',
      flowRelation: { kind: 'none' },
    };
    expect(mayCheckDigression(input, FLOW, noProgress)).toBe(false);
  });
});

/**
 * End-to-end through the REAL `openRun`, so the envelope is the one production
 * computes rather than one the test hands in. Ported from the black-box
 * reproduction written during the audit, which asserted the defect; threading
 * `opened.turnInput` the way `Runtime` does is what makes it prove the fix
 * instead of passing because no envelope was supplied at all.
 */
describe("openRun provenance end-to-end (kind:'flow' opener)", () => {
  async function openFlowRun() {
    const ask = collect({
      id: 'name',
      schema: z.object({ name: z.string().min(1) }),
      required: ['name'],
      onComplete: () => ({ end: 'done' }),
    });
    const flow = defineFlow({
      name: 'intake',
      description: 'Collect a name',
      start: ask,
      nodes: [ask],
    });
    const controlModel = mockV3GenerateObjectModel(async () => ({
      object: {
        action: 'transfer',
        flowName: null,
        agentId: 'billing-agent',
        reason: 'active intake was excluded',
        confidence: 0.95,
      },
    }));
    const agent = defineAgent({
      id: 'intake-agent',
      model: stubModel,
      controlModel,
      flows: [flow],
      routes: [{ agent: 'billing-agent', when: 'billing invoice payment' }],
      experimental: { outOfBandControl: true },
    });
    const opened = await openRun(new Map([[agent.id, agent]]), {
      sessionId: `flow-opener-${crypto.randomUUID()}`,
      input: "hi, I'd like to order something",
      kind: 'flow',
      flowName: flow.name,
      defaultAgentId: agent.id,
      sessionStore: new MemoryStore(),
      mint: () => `flow-opener-run-${crypto.randomUUID()}`,
    });
    return { agent, flow, ask, opened, controlModel };
  }

  it("openRun labels a kind:'flow' opener as flow_start + starts", async () => {
    const { opened, flow } = await openFlowRun();
    expect(opened.turnInput).toEqual({
      origin: 'flow_start',
      flowRelation: { kind: 'starts', flowId: flow.name },
    });
  });

  it('the opener stays in its own flow instead of routing away', async () => {
    const { agent, flow, ask, opened, controlModel } = await openFlowRun();
    const ctx = await createRunContext({
      session: opened.session,
      runState: opened.runState,
      runStore: opened.runStore,
      steps: [],
      toolExecutor: { execute: async () => ({}) },
      model: mockV3ReplyModel(),
      controlModel,
      emit: () => {},
      outOfBandControl: true,
      // Exactly what Runtime does with the value openRun returned.
      turnInput: opened.turnInput,
    });
    const driver = {
      async runExtraction() {
        return { text: '', toolResults: [] };
      },
      async runAgentTurn() {
        return { text: '', toolResults: [] };
      },
      async awaitUser() {
        return {
          type: 'message' as const,
          input: consumePendingUserInput(ctx.session, ctx.runState),
        };
      },
    };

    const result = await runFlow(flow, opened.runState, driver, ctx, agent);

    expect(result).toEqual({ kind: 'awaitingUser' });
    expect(opened.runState.activeFlow).toBe(flow.name);
    expect(opened.runState.activeNode).toBe(ask.id);
  });
});
