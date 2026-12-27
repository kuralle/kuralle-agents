import { Lifecycle } from 'agents/lifecycle';
import { ConversationLoop, TextDriver, TurnCoordinator } from '@kuralle-agents/core';
import { createDurableRuntime } from '../src/createDurableRuntime.js';

import { DurableObject } from 'cloudflare:workers';
import type { ChannelDriver, HarnessConfig, RecoveredRunOutcome, ScheduledJob } from '@kuralle-agents/core';
import {
  LogConflictError,
  RunNotTerminalError,
  StaleWriteError,
  defineAgent,
  sweepJob,
  type DeleteRunOptions,
  type RunFilter,
  type RunState,
  type RunWriteGuard,
  type StepFinalizePatch,
  type StepRecord,
} from '@kuralle-agents/core';
import { SqlPersistentMemoryStore } from '../src/SqlPersistentMemoryStore.js';
import { createSqlExecutor } from '../src/sqlExecutor.js';
import { SqlSessionEventLog } from '../src/SqlSessionEventLog.js';
import { MemorySessionEventLog, type StreamPart } from '@kuralle-agents/core';
import { KuralleAgent } from '../src/KuralleAgent.js';
import { KuralleThreadAgent } from '../src/KuralleThreadAgent.js';
import { SqlTraceStore } from '../src/SqlTraceStore.js';
import { SqlRunStore } from '../src/SqlRunStore.js';
import { DoEffectLedger } from '../src/DoEffectLedger.js';
import { OtelTraceSink } from '@kuralle-agents/core';
import type { BoundAgentRevision, ThreadAssignmentRequest, ThreadPin } from '@kuralle-agents/deployment';
import type { LanguageModel } from 'ai';
import { z } from 'zod';

type RunStoreOp =
  | { op: 'appendStep'; runId: string; record: StepRecord; guard?: RunWriteGuard }
  | {
      op: 'finalizeStep';
      runId: string;
      key: string;
      patch: StepFinalizePatch;
      guard?: RunWriteGuard;
    }
  | { op: 'getSteps'; runId: string }
  | { op: 'getRunState'; runId: string }
  | { op: 'putRunState'; state: RunState; guard?: RunWriteGuard }
  | { op: 'initRun'; state: RunState }
  | { op: 'pruneStepsBeforeEpoch'; runId: string; keepEpoch: number }
  | { op: 'reserveSteps'; runId: string; count: number }
  | { op: 'listRuns'; filter: RunFilter }
  | { op: 'deleteRun'; runId: string; options?: DeleteRunOptions };

function reviveFilter(filter: RunFilter): RunFilter {
  if (filter.deadlineBefore == null) return filter;
  return { ...filter, deadlineBefore: new Date(filter.deadlineBefore) };
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof LogConflictError) {
    return {
      name: error.name,
      message: error.message,
      runId: error.runId,
      expectedIndex: error.expectedIndex,
      actualIndex: error.actualIndex,
    };
  }
  if (error instanceof RunNotTerminalError) {
    return { name: error.name, message: error.message, runId: error.runId, status: error.status };
  }
  if (error instanceof StaleWriteError) {
    return {
      name: error.name,
      message: error.message,
      sessionId: error.sessionId,
      expectedVersion: error.expectedVersion,
      actualVersion: error.actualVersion,
    };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: 'Error', message: String(error) };
}

async function dispatchRunStore(sql: ReturnType<typeof createSqlExecutor>, request: Request): Promise<Response> {
  const store = new SqlRunStore(sql);
  const body = (await request.json()) as RunStoreOp;
  try {
    switch (body.op) {
      case 'appendStep':
        await store.appendStep(body.runId, body.record, body.guard);
        return Response.json({ ok: true, result: null });
      case 'finalizeStep':
        await store.finalizeStep(body.runId, body.key, body.patch, body.guard);
        return Response.json({ ok: true, result: null });
      case 'getSteps':
        return Response.json({ ok: true, result: await store.getSteps(body.runId) });
      case 'getRunState':
        return Response.json({ ok: true, result: await store.getRunState(body.runId) });
      case 'putRunState':
        await store.putRunState(body.state, body.guard);
        return Response.json({ ok: true, result: body.state });
      case 'initRun':
        await store.initRun(body.state);
        return Response.json({ ok: true, result: body.state });
      case 'pruneStepsBeforeEpoch':
        await store.pruneStepsBeforeEpoch(body.runId, body.keepEpoch);
        return Response.json({ ok: true, result: null });
      case 'reserveSteps':
        return Response.json({ ok: true, result: await store.reserveSteps(body.runId, body.count) });
      case 'listRuns': {
        const refs = [];
        for await (const ref of store.listRuns(reviveFilter(body.filter))) {
          refs.push(ref);
        }
        return Response.json({ ok: true, result: refs });
      }
      case 'deleteRun':
        await store.deleteRun(body.runId, body.options);
        return Response.json({ ok: true, result: null });
      default:
        return Response.json({ ok: false, error: { name: 'Error', message: 'unknown op' } }, { status: 400 });
    }
  } catch (error) {
    return Response.json({ ok: false, error: serializeError(error) }, { status: 400 });
  }
}

export class TestMemoryDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/trace-roundtrip') {
      const store = new SqlTraceStore(createSqlExecutor(this.ctx.storage.sql));
      await store.putSpan({
        traceId: 'workerd-trace', spanId: 'root', name: 'turn', kind: 'turn',
        startTime: 10, endTime: 20, status: 'ok', attributes: { sessionId: 'workerd-session' },
      });
      return Response.json(await store.getTrace('workerd-trace'));
    }
    if (url.pathname === '/otel-smoke') {
      let captured: unknown;
      const sink = new OtelTraceSink({
        endpoint: 'https://collector.invalid',
        fetch: async (_input, init) => {
          captured = JSON.parse(String(init?.body));
          return new Response(null, { status: 200 });
        },
      });
      sink.write({
        traceId: '00112233445566778899aabbccddeeff', spanId: '0011223344556677',
        name: 'turn', kind: 'turn', startTime: 10, endTime: 20,
        status: 'ok', attributes: { sessionId: 'workerd-session' },
      });
      await sink.flush();
      return Response.json(captured);
    }
    if (url.pathname === '/event-log-parity') {
      const body = (await request.json()) as {
        sessionId: string;
        script: StreamPart[][];
      };
      const memory = new MemorySessionEventLog();
      const workerd = new SqlSessionEventLog(createSqlExecutor(this.ctx.storage.sql));
      for (const parts of body.script) {
        await memory.append(body.sessionId, parts, 'run-1');
        await workerd.append(body.sessionId, parts, 'run-1');
      }
      const strip = (event: { index: number; runId: string; part: StreamPart }) => ({
        index: event.index,
        runId: event.runId,
        part: event.part,
      });
      const node = (await memory.read(body.sessionId, 0)).events.map(strip);
      const workerdEvents = (await workerd.read(body.sessionId, 0)).events.map(strip);
      return Response.json({ node, workerd: workerdEvents });
    }
    if (url.pathname === '/event-log-write' && request.method === 'POST') {
      const body = (await request.json()) as { sessionId: string; parts: StreamPart[] };
      const store = new SqlSessionEventLog(createSqlExecutor(this.ctx.storage.sql));
      await store.append(body.sessionId, body.parts, 'run-1');
      return Response.json({ ok: true });
    }
    if (url.pathname === '/event-log-read') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const store = new SqlSessionEventLog(createSqlExecutor(this.ctx.storage.sql));
      const { events } = await store.read(sessionId, 0);
      return Response.json({ events });
    }
    if (url.pathname === '/run-store') {
      return dispatchRunStore(createSqlExecutor(this.ctx.storage.sql), request);
    }
    if (url.pathname === '/do-effect-ledger') {
      const sql = createSqlExecutor(this.ctx.storage.sql);
      const ledger = new DoEffectLedger(sql, (fn) => this.ctx.storage.transactionSync(fn));
      ledger.upsert('workerd-sess', {
        effectId: 'eff-charge-1',
        toolName: 'charge_card',
        effectClass: 'non_idempotent_write',
        status: 'dispatched',
        updatedAt: Date.now(),
      });
      ledger.evictCache();
      const { uncertain } = ledger.reconcile('workerd-sess');
      return Response.json({ uncertainCount: uncertain.length, status: uncertain[0]?.status ?? null });
    }
    if (url.pathname !== '/roundtrip') {
      return new Response('not found', { status: 404 });
    }

    const sql = createSqlExecutor(this.ctx.storage.sql);
    const storeA = new SqlPersistentMemoryStore(sql);
    await storeA.saveBlock(
      { key: 'USER', scope: 'user', content: 'workerd-durable', charLimit: 1000 },
      'workerd-owner',
    );

    const storeB = new SqlPersistentMemoryStore(sql);
    const loaded = await storeB.loadBlock('user', 'workerd-owner', 'USER');

    return Response.json({ content: loaded?.content ?? null });
  }
}

/**
 * Workerd parity DO for the DO-alarm wake scheduler: schedules through the
 * real agents-SDK alarm machinery; the callback records the job instead of
 * running a model turn (no provider in workerd tests).
 */
export class TestWakeAgent extends KuralleAgent {
  protected getAgents(): HarnessConfig['agents'] {
    return [{ id: 'a', instructions: 'test agent' }];
  }

  protected getDefaultAgentId(): string {
    return 'a';
  }

  override async runScheduledKuralleJob(job: ScheduledJob): Promise<void> {
    await this.ctx.storage.put('lastJob', job);
  }

  override async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/schedule-wake') {
      const jobId = await this.scheduleWake(0, {
        reason: 'test-nudge',
        payload: { cartId: 'cart-9' },
      });
      return Response.json({ jobId });
    }
    if (url.pathname === '/last-job') {
      const job = (await this.ctx.storage.get('lastJob')) ?? null;
      return Response.json({ job });
    }
    return super.onRequest(request);
  }
}

const approvalDriver = (): ChannelDriver => ({
  async runAgentTurn(_node, ctx) {
    const approval = await ctx.approve({
      title: 'Create support case?',
      description: 'Send the reviewed summary to a human support queue.',
    });
    return { text: approval.approved ? 'created' : 'cancelled', toolResults: [] };
  },
  async awaitUser() {
    return { type: 'message' as const, input: '' };
  },
});

/** Regression fixture for the completion-oriented HTTP approval contract. */
export class TestApprovalAgent extends KuralleAgent {
  protected getAgents(): HarnessConfig['agents'] {
    return [{ id: 'support', instructions: 'Request approval.', model: {} as LanguageModel }];
  }

  protected getDefaultAgentId(): string {
    return 'support';
  }

  protected getRuntimeConfig(): Partial<HarnessConfig> {
    return { driver: approvalDriver() };
  }
}

/** Waits past its deadline when asked to wait; otherwise replies. */
const sweepDriver = (): ChannelDriver => ({
  async runAgentTurn(_node, ctx) {
    const last = ctx.runState.messages.at(-1)?.content;
    if (last === 'fail') throw new Error('this run cannot be recovered');
    if (last === 'blank') return { text: '  ', toolResults: [] };
    if (last !== 'wait') return { text: 'You owe 4200.', toolResults: [] };
    await ctx.signal('continue', { schema: z.object({}).strict(), deadline: Date.now() - 1_000 });
    return { text: 'That request timed out.', toolResults: [] };
  },
  async awaitUser() {
    return { type: 'message' as const, input: '' };
  },
});

/** Answers with the conversation it was given, slowly enough for two turns to overlap if they could. */
const recitingDriver = (): ChannelDriver => {
  let running = 0;
  return {
    async runAgentTurn(_node, ctx) {
      running += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const heard = ctx.runState.messages.map(({ role, content }) => `${role}: ${String(content)}`);
      const text = running > 1 ? 'two turns ran at once' : `[${heard.join(' | ')}]`;
      running -= 1;
      const id = crypto.randomUUID();
      ctx.emit({ channel: 'client', type: 'text-start', payload: { id } });
      ctx.emit({ channel: 'client', type: 'text-delta', payload: { id, delta: text } });
      ctx.emit({ channel: 'client', type: 'text-end', payload: { id } });
      return { text, toolResults: [] };
    },
    async awaitUser() {
      return { type: 'message' as const, input: '' };
    },
  };
};

/** Fixture for a host that also takes calls: `/call` runs a turn outside the chat protocol. */
export class TestCallAgent extends KuralleAgent {
  protected getAgents(): HarnessConfig['agents'] {
    return [{ id: 'desk', instructions: 'Help.', model: {} as LanguageModel }];
  }

  protected getDefaultAgentId(): string {
    return 'desk';
  }

  protected getRuntimeConfig(): Partial<HarnessConfig> {
    return { driver: recitingDriver() };
  }

  override async onRequest(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/call') return super.onRequest(request);
    const { said, heard } = (await request.json()) as { said: string; heard?: string };
    const runtime = await this.getRuntime();
    const sessionId = this.getDurableObjectId();
    const { text } = await runtime.run({ sessionId, input: said, turnId: 'call' });
    if (heard) await runtime.correctTurn(sessionId, 'call', { received: [heard], cutShort: true });
    return Response.json({ response: text });
  }
}

/** Fixture for the run sweeper: seeds a crashed run, then lets the real sweep job finish it. */
export class TestSweepAgent extends KuralleAgent {
  private swept: string[] = [];

  protected getAgents(): HarnessConfig['agents'] {
    return [{ id: 'desk', instructions: 'Help.', model: {} as LanguageModel }];
  }

  protected getDefaultAgentId(): string {
    return 'desk';
  }

  protected getRuntimeConfig(): Partial<HarnessConfig> {
    return { driver: sweepDriver() };
  }

  protected override async onSweptReply(outcome: RecoveredRunOutcome): Promise<void> {
    this.swept.push(outcome.result.text);
    await super.onSweptReply(outcome);
  }

  override async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/crash') {
      const { input, sessionId = this.getDurableObjectId() } = (await request.json()) as {
        input: string;
        sessionId?: string;
      };
      const now = Date.now();
      await new SqlRunStore(this.getSqlExecutor()).initRun({
        runId: sessionId,
        sessionId,
        status: 'running',
        activeAgentId: 'desk',
        state: {},
        messages: [{ role: 'user', content: input }],
        createdAt: now,
        updatedAt: now,
        leaseHolder: 'crashed-isolate',
        leaseExpiresAt: now - 1,
      });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/sweep') {
      await this.runScheduledKuralleJob(sweepJob({ intervalMs: 60_000 }));
      return Response.json({ swept: this.swept, scheduled: this.getSchedules().length });
    }
    if (url.pathname === '/replies') {
      return Response.json(
        this.messages
          .filter((message) => message.role === 'assistant')
          .map((message) => message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')),
      );
    }
    return super.onRequest(request);
  }
}

export class TestStoredFlowsAgent extends KuralleAgent {
  protected getAgents(): HarnessConfig['agents'] {
    return [{ id: 'clerk', instructions: 'Help.', model: {} as LanguageModel }];
  }

  protected getDefaultAgentId(): string {
    return 'clerk';
  }
}

function testPin(request: ThreadAssignmentRequest): ThreadPin {
  return {
    tenantId: request.tenantId,
    threadId: request.threadId,
    agentEntityId: request.agentEntityId,
    agentVersionId: 'version-1',
    artifactDigest: 'a'.repeat(64),
    runtimeRevisionId: 'runtime-1',
    releaseId: 'release-1',
    environment: request.environment,
    configGeneration: request.configGeneration ?? 1,
    secretGeneration: request.secretGeneration ?? 1,
    assignedAt: request.assignedAt ?? '2026-08-01T00:00:00.000Z',
  };
}

/** Workerd fixture: a stored-flows write must miss the pin-key cache on the next bind. */
export class TestThreadStoredFlowsAgent extends KuralleThreadAgent {
  private binds = 0;

  protected authorizeThreadInitialization(): boolean {
    return true;
  }

  protected async assignThread(request: ThreadAssignmentRequest): Promise<ThreadPin> {
    return testPin(request);
  }

  protected async bindPinnedAgent(pin: ThreadPin): Promise<BoundAgentRevision> {
    this.binds += 1;
    const agent = defineAgent({
      id: 'support',
      instructions: 'Help.',
      model: {} as LanguageModel,
    });
    return {
      artifact: {
        schemaVersion: 1,
        artifactId: 'artifact-1',
        digest: pin.artifactDigest,
        compiler: { name: 'kuralle', version: '0' },
        runtimeApiRange: '0.x',
        agent: { id: agent.id, model: 'test' },
        instructions: [],
        skills: [],
        references: [],
        workspaceSeed: [],
        agents: [],
        tools: [],
        flows: [],
        policies: {},
        requiredCapabilities: [],
        secretRefs: [],
        sourceMap: [],
      },
      agent,
      deployment: {
        tenantId: pin.tenantId,
        agentEntityId: pin.agentEntityId,
        agentVersionId: pin.agentVersionId,
        artifactDigest: pin.artifactDigest,
        releaseId: pin.releaseId,
        runtimeRevisionId: pin.runtimeRevisionId,
        environment: pin.environment,
        configGeneration: pin.configGeneration,
        secretGeneration: pin.secretGeneration,
      },
      references: [],
      workspaceSeed: [],
    };
  }

  override async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/_test/bind')) {
      await this.resolveRuntimeDefinition();
      return Response.json({ binds: this.binds });
    }
    return super.onRequest(request);
  }
}

export default {
  async fetch() {
    return new Response('ok');
  },
};

export class TestLoop extends DurableObject {
  readonly lifecycle = Lifecycle.install(this);
  private readonly coordinator = new TurnCoordinator();

  async onRequest(request: Request): Promise<Response> {
    const sessionId = this.ctx.id.toString();
    const driver = new TextDriver({
      modelLoop: new ConversationLoop(async ({ messages }, emit) => {
        emit(String(messages.filter(m => m.role === 'user').length));
        return { calls: [], messages: [], finishReason: 'stop' };
      }),
    });
    const runtime = await createDurableRuntime(createSqlExecutor(this.ctx.storage.sql), sessionId, {
      agents: [defineAgent({ id: 'desk', instructions: 'Count turns', model: {} as LanguageModel })],
      defaultAgentId: 'desk', coordinator: this.coordinator, driver,
    });
    const id = await request.text();
    const result = await runtime.run({ input: id, idempotencyKey: id, sessionId });
    return Response.json({ text: result.text });
  }
}
