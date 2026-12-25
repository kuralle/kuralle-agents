import { describe, expect, it } from 'bun:test';
import { TextDriver } from '../../src/runtime/channels/TextDriver.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { buildHostControlTools } from '../../src/runtime/hostControlTools.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { setupDurableHarness } from '../core-durable/helpers.js';
import {
  mockV3MultiStepStreamModel,
  mockV3ToolCallStreamResult,
} from '../helpers/mockLanguageModelV3Results.js';

describe('TextDriver control break', () => {
  it('stops the speaking loop after a control tool sets out.control (exactly one streamText)', async () => {
    let streamCalls = 0;
    const hostAgent = defineAgent({
      id: 'host',
      instructions: 'Route the user',
      routes: [{ agent: 'billing', when: 'billing questions' }],
    });
    const controlTools = buildHostControlTools(hostAgent);
    const toolName = Object.keys(controlTools)[0]!;

    const model = mockV3MultiStepStreamModel([
      () => {
        streamCalls += 1;
        return mockV3ToolCallStreamResult(
          toolName,
          'call-handoff',
          JSON.stringify({ targetAgentId: 'billing', reason: 'user asked' }),
          10,
        );
      },
      () => {
        streamCalls += 1;
        return mockV3ToolCallStreamResult(
          toolName,
          'call-should-not-run',
          JSON.stringify({ targetAgentId: 'billing', reason: 'never' }),
          100,
        );
      },
    ]);

    const { session, runStore, runState } = await setupDurableHarness('ctrl-break', 'ctrl-break');
    runState.messages = [{ role: 'user', content: 'Route me' }];
    const toolExecutor = new CoreToolExecutor({ tools: controlTools });
    const ctx = await createRunContext({
      session,
      runState,
      runStore,
      steps: [],
      toolExecutor,
      model,
      emit: () => {},
    });

    const driver = new TextDriver({ toolDefs: controlTools });
    const result = await driver.runAgentTurn(
      {
        node: { id: 'host', instructions: 'Route the user' },
        prompt: 'Route the user',
        hostControl: { dispatchMode: 'strict', advisoryDispatch: false },
        localTools: controlTools,
        tools: {},
      },
      ctx,
    );

    expect(result.control?.type).toBe('handoff');
    expect(streamCalls).toBe(1);
  });
});
