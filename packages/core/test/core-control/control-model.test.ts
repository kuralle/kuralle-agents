import { describe, expect, it } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { TextDriver } from '../../src/runtime/channels/TextDriver.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { classifyHostTarget } from '../../src/runtime/select.js';
import { hostLoop } from '../../src/runtime/hostLoop.js';
import { setupDurableHarness } from '../core-durable/helpers.js';
import {
  mockV3GenerateResult,
  mockV3StreamResult,
} from '../helpers/mockLanguageModelV3Results.js';

function taggedModel(tag: string): MockLanguageModelV3 {
  return new MockLanguageModelV3({ provider: tag, modelId: tag });
}

describe('control model channel (H2)', () => {
  it('defaults controlModel to the speaker model when unset', async () => {
    const speaker = taggedModel('speaker');
    const { session, runStore, runState } = await setupDurableHarness('ctrl-default', 'ctrl-default-run');
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: speaker,
      emit: () => {},
    });
    expect(ctx.controlModel).toBe(speaker);
    expect(ctx.model).toBe(speaker);
  });

  it('uses agent.controlModel override when set', async () => {
    const speaker = taggedModel('speaker');
    const control = taggedModel('control');
    const { session, runStore, runState } = await setupDurableHarness('ctrl-override', 'ctrl-override-run');
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: speaker,
      controlModel: control,
      emit: () => {},
    });
    expect(ctx.model).toBe(speaker);
    expect(ctx.controlModel).toBe(control);
  });

  it('classifyHostTarget uses the passed model at temperature 0', async () => {
    const control = new MockLanguageModelV3({
      doGenerate: async () =>
        mockV3GenerateResult(
          JSON.stringify({
            action: 'transfer',
            agentId: 'billing',
            reason: 'invoice',
          }),
        ),
    });

    const { runState } = await setupDurableHarness('ctrl-route', 'ctrl-route-run');
    runState.messages = [{ role: 'user', content: 'help me with my invoice' }];

    const verdict = await classifyHostTarget({
      agent: {
        id: 'router',
        routes: [
          { agent: 'billing', when: 'billing questions' },
          { agent: 'support', when: 'general support' },
        ],
      },
      run: runState,
      model: control,
      allowKeep: false,
    });

    expect(verdict.action).toBe('transfer');
    expect(verdict.targetAgentId).toBe('billing');
    expect(control.doGenerateCalls).toHaveLength(1);
    expect(control.doGenerateCalls[0]?.temperature).toBe(0);
  });

  it('hostLoop passes ctx.controlModel to classify on pure dispatchers', async () => {
    const speaker = taggedModel('speaker');
    const control = taggedModel('control');
    let selectModel: import('ai').LanguageModel | undefined;

    const agent = {
      id: 'router',
      routes: [
        { agent: 'billing', when: 'billing' },
        { agent: 'support', when: 'support' },
      ],
      model: speaker,
    };
    const { session, runStore, runState } = await setupDurableHarness('ctrl-host', 'ctrl-host-run');
    runState.messages = [{ role: 'user', content: 'billing please' }];

    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: speaker,
      controlModel: control,
      emit: () => {},
    });

    const driver = {
      async runAgentTurn() {
        return { text: '', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message' as const, input: 'more' };
      },
    };

    await hostLoop({
      agent,
      run: runState,
      driver,
      ctx,
      classify: async (opts) => {
        selectModel = opts.model;
        return { action: 'transfer', targetAgentId: 'billing' };
      },
    });

    expect(selectModel).toBe(control);
  });

  it('runAgentTurn (speaker) uses ctx.model without forcing temperature 0', async () => {
    const speaker = new MockLanguageModelV3({
      doStream: async () => mockV3StreamResult('Hi'),
    });
    const control = taggedModel('control');

    const { session, runStore, runState } = await setupDurableHarness('ctrl-speaker', 'ctrl-speaker-run');
    runState.messages = [{ role: 'user', content: 'hello' }];
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: speaker,
      controlModel: control,
      emit: () => {},
    });

    await new TextDriver().runAgentTurn({ node: { id: 'greet', instructions: 'Say hello' }, prompt: 'Say hello', tools: {} }, ctx);

    expect(speaker.doStreamCalls).toHaveLength(1);
    expect(control.doStreamCalls).toHaveLength(0);
    expect(speaker.doStreamCalls[0]?.temperature).toBeUndefined();
  });
});
