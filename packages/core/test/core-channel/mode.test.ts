import { describe, expect, it } from 'bun:test';
import type { ValidationCapability } from '../../src/capabilities/ValidationCapability.js';
import type { OutputProcessor } from '../../src/types/processors.js';
import type { RunContext } from '../../src/types/run-context.js';
import { resolveStreamMode } from '../../src/runtime/channels/streaming/mode.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { makeRunState, makeTestSession, stubModel } from '../core-durable/helpers.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';

async function makeCtx(overrides: {
  outputProcessors?: OutputProcessor[];
  validationPolicies?: ValidationCapability[];
}): Promise<RunContext> {
  const session = makeTestSession('mode-test');
  const memoryStore = new MemoryStore();
  await memoryStore.save(session);
  const runStore = new SessionRunStore(memoryStore, session.id);
  const runState = makeRunState(session.id, 'mode-run');
  await runStore.initRun(runState);
  return createRunContext({
    session,
    runState,
    runStore,
    steps: [],
    toolExecutor: new CoreToolExecutor({ tools: {} }),
    model: stubModel,
    outputProcessors: overrides.outputProcessors,
    validationPolicies: overrides.validationPolicies,
  });
}

const sentencePolicy: ValidationCapability = {
  name: 'sentence-policy',
  streamGranularity: 'sentence',
  validate: async () => ({ decision: 'continue', confidence: 1 }),
};

const turnPolicy: ValidationCapability = {
  name: 'turn-policy',
  streamGranularity: 'turn',
  validate: async () => ({ decision: 'continue', confidence: 1 }),
};

const defaultPolicy: ValidationCapability = {
  name: 'default-policy',
  validate: async () => ({ decision: 'continue', confidence: 1 }),
};

const sentenceProcessor: OutputProcessor = {
  id: 'sentence-processor',
  streamGranularity: 'sentence',
  process: () => ({ action: 'allow' }),
};

const turnProcessor: OutputProcessor = {
  id: 'turn-processor',
  streamGranularity: 'turn',
  process: () => ({ action: 'allow' }),
};

const defaultProcessor: OutputProcessor = {
  id: 'default-processor',
  process: () => ({ action: 'allow' }),
};

describe('resolveStreamMode', () => {
  it('returns token when no gates are configured', async () => {
    const ctx = await makeCtx({});
    expect(resolveStreamMode(ctx)).toBe('token');
  });

  it('returns sentence for a single sentence validation policy', async () => {
    const ctx = await makeCtx({ validationPolicies: [sentencePolicy] });
    expect(resolveStreamMode(ctx)).toBe('sentence');
  });

  it('returns sentence for a single sentence output processor', async () => {
    const ctx = await makeCtx({ outputProcessors: [sentenceProcessor] });
    expect(resolveStreamMode(ctx)).toBe('sentence');
  });

  it('returns turn for an explicit turn validation policy', async () => {
    const ctx = await makeCtx({ validationPolicies: [turnPolicy] });
    expect(resolveStreamMode(ctx)).toBe('turn');
  });

  it('returns turn when streamGranularity is undeclared (REQ-5 default)', async () => {
    const ctx = await makeCtx({ validationPolicies: [defaultPolicy] });
    expect(resolveStreamMode(ctx)).toBe('turn');
  });

  it('returns turn when streamGranularity is undeclared on an output processor', async () => {
    const ctx = await makeCtx({ outputProcessors: [defaultProcessor] });
    expect(resolveStreamMode(ctx)).toBe('turn');
  });

  it('coarsest wins: sentence processor plus turn policy yields turn', async () => {
    const ctx = await makeCtx({
      outputProcessors: [sentenceProcessor],
      validationPolicies: [turnPolicy],
    });
    expect(resolveStreamMode(ctx)).toBe('turn');
  });
});
