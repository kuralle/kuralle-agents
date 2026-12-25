import { describe, expect, it } from 'bun:test';
import type { ValidationCapability, ValidateInput } from '../../src/capabilities/ValidationCapability.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { TextDriver } from '../../src/runtime/channels/TextDriver.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { resolveAgentPolicies } from '../../src/runtime/policies/resolvePolicies.js';
import { applyPostTurnPolicies } from '../../src/runtime/policies/agentTurn.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { setupDurableHarness, stubModel } from '../core-durable/helpers.js';
import {
  buildAutoRetrieveProvider,
  buildKnowledgeProvider,
  runGatherPhase,
} from '../../src/runtime/grounding/index.js';
import { createInMemoryKnowledgeConfig } from '../../src/runtime/grounding/inMemoryKnowledge.js';
import type { SourceRef } from '../../src/types/knowledge.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';

describe('H6 validation & grounding gate', () => {
  it('reachable: agent validate policies are wired and validate() is called post-turn', async () => {
    const calls: ValidateInput[] = [];
    const policy: ValidationCapability = {
      name: 'spy-validation',
      async validate(input) {
        calls.push(input);
        return { decision: 'continue', confidence: 1 };
      },
    };

    const agent = defineAgent({ id: 'a', validate: [policy], model: stubModel });
    const policies = resolveAgentPolicies(agent);
    expect(policies.validationPolicies).toHaveLength(1);
    expect(policies.validationPolicies[0]?.name).toBe('spy-validation');

    const { session, runStore, runState } = await setupDurableHarness('h6-reach', 'h6-reach-run');
    runState.messages = [{ role: 'user', content: 'status?' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: mockV3StreamTextModel('model claims order placed'),
      validationPolicies: policies.validationPolicies,
      emit: () => {},
    });

    await new TextDriver().runAgentTurn({ node: { id: 'r', instructions: 'Reply' }, prompt: 'Reply', tools: {} }, ctx);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.assistantOutput).toBe('model claims order placed');
  });

  it('block: blocked text is replaced with safe message and model text is never emitted', async () => {
    const policy: ValidationCapability = {
      name: 'block-hallucination',
      async validate() {
        return {
          decision: 'block',
          confidence: 0.1,
          rationale: 'ungrounded claim',
          userFacingMessage: 'I cannot confirm that yet.',
        };
      },
    };

    const emitted: string[] = [];
    const { session, runStore, runState } = await setupDurableHarness('h6-block', 'h6-block-run');
    runState.messages = [{ role: 'user', content: 'place order' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: mockV3StreamTextModel('Your order has been placed!'),
      validationPolicies: [policy],
      emit: (part) => {
        if (part.type === 'text-delta') {
          emitted.push(part.payload.delta);
        }
      },
    });

    const turn = await new TextDriver().runAgentTurn({ node: { id: 'main', instructions: 'main' }, prompt: 'main', tools: {} }, ctx);
    expect(turn.text).toBe('I cannot confirm that yet.');
    expect(emitted.join('')).toBe('I cannot confirm that yet.');
    expect(emitted.join('')).not.toContain('order has been placed');
  });

  it('citations threaded: ValidateInput.knowledgeCitations reflect retrieved docs', async () => {
    let received: SourceRef[] = [];
    const policy: ValidationCapability = {
      name: 'citation-check',
      async validate(input) {
        received = [...input.knowledgeCitations];
        return { decision: 'continue', confidence: 1 };
      },
    };

    const agent = defineAgent({ id: 'support', knowledge: { autoRetrieve: true }, model: stubModel });
    const knowledgeProvider = buildKnowledgeProvider(
      createInMemoryKnowledgeConfig([{ text: 'Return window is 45 days.', id: 'returns-doc' }]),
    );
    const autoRetrieve = buildAutoRetrieveProvider(knowledgeProvider, agent);
    expect(autoRetrieve).toBeDefined();

    const { session, runStore, runState } = await setupDurableHarness('h6-cite', 'h6-cite-run');
    runState.messages = [{ role: 'user', content: 'What is the return window?' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: mockV3StreamTextModel('Answer from docs'),
      autoRetrieve,
      validationPolicies: [policy],
      emit: () => {},
    });

    const gather = await runGatherPhase(ctx);
    expect(gather.citations?.length).toBeGreaterThan(0);

    await new TextDriver().runAgentTurn({ node: { id: 'r', instructions: 'Use knowledge' }, prompt: 'Use knowledge', tools: {} }, ctx);

    expect(received.length).toBeGreaterThan(0);
    expect(received.some((c) => c.id === 'returns-doc')).toBe(true);
  });

  it('parity: no validate behaves like baseline (model text emitted)', async () => {
    const modelText = 'plain answer without gate';
    const emitted: string[] = [];
    const { session, runStore, runState } = await setupDurableHarness('h6-parity', 'h6-parity-run');
    runState.messages = [{ role: 'user', content: 'hi' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: mockV3StreamTextModel(modelText),
      emit: (part) => {
        if (part.type === 'text-delta') {
          emitted.push(part.payload.delta);
        }
      },
    });

    const turn = await new TextDriver().runAgentTurn({ node: { id: 'r', instructions: 'Reply' }, prompt: 'Reply', tools: {} }, ctx);
    expect(turn.text).toBe(modelText);
    expect(emitted).toEqual([modelText]);

    const post = await applyPostTurnPolicies(ctx, modelText, []);
    expect(post).toEqual({ proceed: true, text: modelText });
  });

  it('audit: block and escalate append validation/safety/escalation entries', async () => {
    const blockPolicy: ValidationCapability = {
      name: 'audit-block',
      async validate() {
        return {
          decision: 'block',
          confidence: 0,
          rationale: 'blocked',
          userFacingMessage: 'blocked safe',
        };
      },
    };

    const { session, runStore, runState } = await setupDurableHarness('h6-audit', 'h6-audit-run');
    runState.messages = [{ role: 'user', content: 'x' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: stubModel,
      validationPolicies: [blockPolicy],
      emit: () => {},
    });

    await applyPostTurnPolicies(ctx, 'bad output', []);

    const types = session.metadata?.audit?.map((e) => e.type) ?? [];
    expect(types).toContain('safety-block');
    expect(types).toContain('validation');

    session.metadata!.audit = [];
    const escPolicy: ValidationCapability = {
      name: 'audit-esc',
      async validate() {
        return { decision: 'escalate', confidence: 0.1, rationale: 'esc', escalationReason: 'low-confidence' };
      },
    };
    ctx.validationPolicies = [escPolicy];
    await applyPostTurnPolicies(ctx, 'bad', []);
    const types2 = session.metadata?.audit?.map((e) => e.type) ?? [];
    expect(types2).toContain('escalation');
    expect(types2).toContain('validation');
  });
});
