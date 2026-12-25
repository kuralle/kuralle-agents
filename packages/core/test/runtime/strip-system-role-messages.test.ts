import { describe, expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { ConversationLoop } from '../../src/runtime/channels/ConversationLoop.js';
import type { ModelTurnLoopInput, ModelTurnLoopState } from '../../src/runtime/channels/ModelTurnLoop.js';
import { rejectSystemRoleInCallerMessages } from '../../src/runtime/stripSystemRoleMessages.js';
import { openRun } from '../../src/runtime/openRun.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { makeRunState, makeTestSession, stubModel } from '../core-durable/helpers.js';

const defaultAgentId = 'agent-1';

function agentsMap() {
  const agent = defineAgent({ id: defaultAgentId, model: stubModel });
  return new Map([[agent.id, agent]]);
}

describe('reject system-role messages from callers and model inputs', () => {
  it('rejects system-role seedMessages with a clear error', async () => {
    const sessionId = 'seed-reject-sess';
    const store = new MemoryStore();
    await store.save(makeTestSession(sessionId));

    await expect(
      openRun(agentsMap(), {
        sessionId,
        defaultAgentId,
        sessionStore: store,
        seedMessages: [{ role: 'system', content: 'You are helpful.' }],
      }),
    ).rejects.toThrow("seedMessages must not contain role: 'system' messages");

    expect(() =>
      rejectSystemRoleInCallerMessages(
        [{ role: 'system', content: 'nope' }],
        'seedMessages',
      ),
    ).toThrow("seedMessages must not contain role: 'system' messages");
  });

  it('rejects system-role historyDelta with a clear error', async () => {
    const sessionId = 'delta-reject-sess';
    const store = new MemoryStore();
    await store.save(makeTestSession(sessionId));
    const runStore = new SessionRunStore(store, sessionId);
    const runState = makeRunState(sessionId, sessionId);
    runState.messages = [{ role: 'user', content: 'hi' }];
    await runStore.putRunState(runState);

    await expect(
      openRun(agentsMap(), {
        sessionId,
        defaultAgentId,
        sessionStore: store,
        runStore,
        historyDelta: [{ role: 'system', content: 'injected' }],
      }),
    ).rejects.toThrow("historyDelta must not contain role: 'system' messages");
  });

  it('ConversationLoop guard fires before streamText', async () => {
    const session = makeTestSession('guard-sess');
    const memoryStore = new MemoryStore();
    await memoryStore.save(session);
    const runStore = new SessionRunStore(memoryStore, 'guard-sess');
    const runState = makeRunState('guard-sess', 'guard-run');
    await runStore.initRun(runState);

    const ctx = await createRunContext({
      session,
      runStore,
      runState,
      steps: [],
      toolExecutor: new CoreToolExecutor({ tools: {} }),
      model: stubModel,
      emit: () => {},
    });

    const input = {
      purpose: 'speaking',
      node: { id: 'answer', localTools: {} },
      ctx,
      model: stubModel,
      messages: [{ role: 'system', content: 'legacy leak' }, { role: 'user', content: 'hi' }],
      system: [],
      volatileSystemBlocks: [],
      tools: {},
      maxSteps: 1,
    } as unknown as ModelTurnLoopInput;
    const state: ModelTurnLoopState = { toolResults: [], toolCallsMade: [], toolMessages: [] };

    await expect(
      new ConversationLoop().run(input, state, () => {}),
    ).rejects.toThrow("Model message at index 0 has role 'system'");
  });
});
