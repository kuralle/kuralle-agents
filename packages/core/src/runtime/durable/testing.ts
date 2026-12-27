/**
 * Shared contract-test harness for every `RunStore` adapter.
 *
 * Every store adapter (SessionRunStore, postgres-store, cf-agent DO-SQLite)
 * MUST pass this contract. Adapters call
 * `runRunStoreContract(() => new MyStore(...), { describe, test, expect, beforeEach })`
 * from a bun or vitest file — the harness is injected so this module can load
 * under workerd (no `bun:test` import).
 *
 * This helper is NOT re-exported from the package's main barrel — import
 * explicitly from `@kuralle-agents/core/runtime/durable/testing`.
 */
import type { InterruptRequest, RunFilter, RunRef, RunState, StepRecord } from './types.js';
import type { RunStore } from './RunStore.js';
import { RunLeaseLostError, RunNotFoundError, RunNotTerminalError } from './RunStore.js';
import { transferRunLease } from './runLease.js';
import { StaleWriteError } from '../../session/SessionStore.js';

type TestBlock = () => void | Promise<void>;

export interface RunStoreContractApi {
  describe: (name: string, fn: () => void) => void;
  test: (name: string, fn: TestBlock) => void;
  beforeEach: (fn: TestBlock) => void;
  expect: (actual: unknown) => {
    toEqual(expected: unknown): void;
    toBe(expected: unknown): void;
    toHaveProperty(key: string): void;
    toBeNull(): void;
    not: {
      toHaveProperty(key: string): void;
      toBeNull(): void;
    };
    rejects: {
      toBeInstanceOf(expected: unknown): unknown;
    };
  };
}

export type RunStoreFactory = () => RunStore | Promise<RunStore>;

const T0 = 1_700_000_000_000;

const MIXED_IDS = [
  'r-conv-running',
  'r-conv-paused',
  'r-flow-paused',
  'r-flow-other',
  'r-conv-finished',
  'r-flow-error',
  'r-flow-aborted',
] as const;

function interrupt(requestId: string, deadline: number | null): InterruptRequest {
  return {
    requestId,
    kind: 'approval',
    signalName: '__approval',
    callsite: '0',
    resumeKey: `resume:${requestId}`,
    createdAt: T0,
    deadline,
    display: { title: '__approval' },
    allowedDecisions: ['approve', 'deny'],
    responseSchema: {},
  };
}

function runState(runId: string, overrides: Partial<RunState> = {}): RunState {
  return {
    runId,
    sessionId: 'conformance',
    status: 'running',
    activeAgentId: 'agent-1',
    state: {},
    messages: [],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

const journalStep: StepRecord = {
  index: 0,
  key: 'k0',
  kind: 'tool',
  name: 'charge',
  status: 'finished',
  startedAt: T0,
  finishedAt: T0,
  epoch: 0,
};

async function seedMixed(store: RunStore): Promise<void> {
  await store.putRunState(runState('r-conv-running'));
  await store.putRunState(
    runState('r-conv-paused', {
      status: 'paused',
      waitingFor: interrupt('req-approval', T0 + 5_000),
    }),
  );
  await store.putRunState(
    runState('r-flow-paused', {
      status: 'paused',
      waitingFor: interrupt('req-flow', T0 + 1_000),
    }),
  );
  await store.putRunState(
    runState('r-flow-other', {
      status: 'paused',
      waitingFor: interrupt('req-other', T0 + 9_000),
    }),
  );
  await store.putRunState(runState('r-conv-finished', { status: 'finished' }));
  await store.putRunState(
    runState('r-flow-error', { status: 'error' }),
  );
  await store.putRunState(
    runState('r-flow-aborted', { status: 'aborted' }),
  );
}

async function collectRefs(store: RunStore, filter: RunFilter): Promise<RunRef[]> {
  const refs: RunRef[] = [];
  for await (const ref of store.listRuns(filter)) {
    refs.push(ref);
  }
  return refs;
}

function idsOf(refs: RunRef[]): string[] {
  return refs.map((ref) => ref.runId).sort();
}

/**
 * Registers the shared RunStore contract tests. Must be invoked at the
 * top level of a test file with that file's `describe`/`test`/`expect`/`beforeEach`.
 */
export function runRunStoreContract(factory: RunStoreFactory, t: RunStoreContractApi): void {
  const { describe, test, expect, beforeEach } = t;
  describe('RunStore contract', () => {
    describe('listRuns filters', () => {
      let store: RunStore;

      beforeEach(async () => {
        store = await factory();
        await seedMixed(store);
      });

      test('empty filter returns every seeded run and no journal payload', async () => {
        const refs = await collectRefs(store, {});
        expect(idsOf(refs)).toEqual([...MIXED_IDS].sort());
        for (const ref of refs) {
          expect(ref).not.toHaveProperty('steps');
          expect(ref).not.toHaveProperty('messages');
          expect(ref).not.toHaveProperty('state');
        }
        const runningRef = refs.find((ref) => ref.runId === 'r-conv-running');
        expect(runningRef?.status).toBe('running');
      });

      test('filters by status', async () => {
        expect(idsOf(await collectRefs(store, { status: 'paused' }))).toEqual([
          'r-conv-paused',
          'r-flow-other',
          'r-flow-paused',
        ]);
        expect(idsOf(await collectRefs(store, { status: 'finished' }))).toEqual([
          'r-conv-finished',
        ]);
      });

      test('filters by kind, treating absent kind as conversation', async () => {
        expect(idsOf(await collectRefs(store, {}))).toEqual([...MIXED_IDS].sort());
      });

      test('filters by waitingSignalId against waitingFor.requestId', async () => {
        const refs = await collectRefs(store, { waitingSignalId: 'req-approval' });
        expect(idsOf(refs)).toEqual(['r-conv-paused']);
        expect(refs[0]?.waitingFor?.requestId).toBe('req-approval');
        expect(refs[0]?.waitingFor?.signalName).toBe('__approval');
        expect(idsOf(await collectRefs(store, { waitingSignalId: 'req-flow' }))).toEqual([
          'r-flow-paused',
        ]);
      });

      test('filters by deadlineBefore against waitingFor.deadline', async () => {
        expect(idsOf(await collectRefs(store, { deadlineBefore: new Date(T0 + 3_000) }))).toEqual([
          'r-flow-paused',
        ]);
        expect(idsOf(await collectRefs(store, { deadlineBefore: new Date(T0 + 6_000) }))).toEqual([
          'r-conv-paused',
          'r-flow-paused',
        ]);
      });
    });

    describe('deleteRun', () => {
      let store: RunStore;

      beforeEach(async () => {
        store = await factory();
      });

      test('removes journal and state together for a terminal run', async () => {
        await store.putRunState(runState('r-del', { status: 'finished' }));
        await store.appendStep('r-del', journalStep);
        expect(await store.getRunState('r-del')).not.toBeNull();
        expect((await store.getSteps('r-del')).map((step) => step.key)).toEqual(['k0']);

        await store.deleteRun('r-del');

        expect(await store.getRunState('r-del')).toBeNull();
        expect(await store.getSteps('r-del')).toEqual([]);
      });

      test('refuses a paused run with a live approval unless force is passed', async () => {
        await store.putRunState(
          runState('r-paused', {
            status: 'paused',
            waitingFor: interrupt('req-live', T0 + 1_000),
          }),
        );
        await store.appendStep('r-paused', journalStep);

        await expect(store.deleteRun('r-paused')).rejects.toBeInstanceOf(RunNotTerminalError);
        expect(await store.getRunState('r-paused')).not.toBeNull();
        expect((await store.getSteps('r-paused')).length).toBe(1);

        await store.deleteRun('r-paused', { force: true });
        expect(await store.getRunState('r-paused')).toBeNull();
        expect(await store.getSteps('r-paused')).toEqual([]);
      });

      test('refuses a running run unless force is passed', async () => {
        await store.putRunState(runState('r-running', { status: 'running' }));

        await expect(store.deleteRun('r-running')).rejects.toBeInstanceOf(RunNotTerminalError);
        expect(await store.getRunState('r-running')).not.toBeNull();

        await store.deleteRun('r-running', { force: true });
        expect(await store.getRunState('r-running')).toBeNull();
      });

      test('throws RunNotFoundError for an unknown runId', async () => {
        await expect(store.deleteRun('does-not-exist')).rejects.toBeInstanceOf(RunNotFoundError);
      });
    });

    describe('guarded writes', () => {
      const mine = { leaseHolder: 'process-a' };
      let store: RunStore;

      beforeEach(async () => {
        store = await factory();
        await store.putRunState(runState('r-held', mine));
        await store.appendStep('r-held', { ...journalStep, status: 'paused' });
      });

      const writes: Array<[string, () => Promise<void>]> = [
        ['appendStep', () => store.appendStep('r-held', { ...journalStep, index: 1, key: 'k1' }, mine)],
        ['finalizeStep', () => store.finalizeStep('r-held', 'k0', { status: 'running' }, mine)],
        ['putRunState', async () => {
          const state = (await store.getRunState('r-held'))!;
          await store.putRunState({ ...state, activeAgentId: 'agent-2' }, mine);
        }],
      ];
      const snapshot = async () => ({
        steps: (await store.getSteps('r-held')).map(({ key, status }) => [key, status]),
        agent: (await store.getRunState('r-held'))?.activeAgentId,
      });

      test('the store declares that it checks the guard itself', () => {
        expect(store.guardsWrites).toBe(true);
      });

      test('go through while the holder has the run', async () => {
        for (const [, write] of writes) await write();
        expect(await snapshot()).toEqual({
          steps: [
            ['k0', 'running'],
            ['k1', 'finished'],
          ],
          agent: 'agent-2',
        });
      });

      for (const [name, write] of writes) {
        test(`${name} writes nothing after another process took the run`, async () => {
          const state = (await store.getRunState('r-held'))!;
          await store.putRunState({ ...state, leaseHolder: 'process-b' });
          const before = await snapshot();
          await expect(write()).rejects.toBeInstanceOf(RunLeaseLostError);
          expect(await snapshot()).toEqual(before);
        });
      }

      test('another process can take the run, and the holder can then write nothing', async () => {
        expect(await transferRunLease(store, 'r-held', 'process-a', 'process-b')).toBe(true);
        expect((await store.getRunState('r-held'))?.leaseHolder).toBe('process-b');
        for (const [, write] of writes.slice(0, 2)) {
          await expect(write()).rejects.toBeInstanceOf(RunLeaseLostError);
        }
        expect(await transferRunLease(store, 'r-held', 'process-a', 'process-c')).toBe(false);
        expect((await store.getRunState('r-held'))?.leaseHolder).toBe('process-b');
      });

      test('putRunState rejects a write that was made from an older read', async () => {
        const [first, second] = [await store.getRunState('r-held'), await store.getRunState('r-held')];
        await store.putRunState({ ...first!, activeAgentId: 'agent-2' });
        await expect(
          store.putRunState({ ...second!, activeAgentId: 'agent-3' }),
        ).rejects.toBeInstanceOf(StaleWriteError);
        expect((await store.getRunState('r-held'))?.activeAgentId).toBe('agent-2');
      });

      test('initRun does not replace a run that exists', async () => {
        if (!store.initRun) return;
        const other = runState('r-held', { activeAgentId: 'agent-3' });
        await expect(store.initRun(other)).rejects.toBeInstanceOf(StaleWriteError);
        expect((await store.getRunState('r-held'))?.activeAgentId).toBe('agent-1');
      });

      test('putRunState does not bring back a deleted run', async () => {
        await store.deleteRun('r-held', { force: true });
        await expect(store.putRunState(runState('r-held', mine), mine)).rejects.toBeInstanceOf(
          RunLeaseLostError,
        );
        expect(await store.getRunState('r-held')).toBeNull();
      });
    });
  });
}
