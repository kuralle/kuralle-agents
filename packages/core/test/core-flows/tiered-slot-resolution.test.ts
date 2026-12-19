import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { collect, defineFlow } from '../../src/types/flow.js';
import { runFlow } from '../../src/flow/runFlow.js';
import { createRunContext } from '../../src/runtime/ctx.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { setupDurableHarness } from '../core-durable/helpers.js';
import {
  createExtractionSubmitTool,
  getCollectData,
} from '../../src/flow/extraction.js';
import { resolveDeterministicSlots } from '../../src/flow/slotResolution.js';
import { FLOW_INPUT_KEY, rehydrateFlow } from '../../src/flows/definition/index.js';
import { TraceRecorder } from '../../src/runtime/TraceRecorder.js';
import type { StreamPart } from '../../src/types/stream.js';
import type { ChannelDriver } from '../../src/types/channel.js';

const URGENCY = ['emergency', 'urgent', 'routine'] as const;

function spyDriver(opts: {
  onExtraction?: () => void;
  submit?: Record<string, unknown>;
  nodeId?: string;
}): ChannelDriver & { extractionCalls: number } {
  const nodeId = opts.nodeId ?? 'intake';
  const driver = {
    extractionCalls: 0,
    async runExtraction() {
      driver.extractionCalls += 1;
      opts.onExtraction?.();
      const result = opts.submit ?? {};
      return {
        text: '',
        toolResults: [
          {
            name: `submit_${nodeId}_data`,
            args: result,
            result,
          },
        ],
      };
    },
    async runAgentTurn() {
      return { text: '', toolResults: [] };
    },
    async awaitUser() {
      return { type: 'message' as const, input: 'next' };
    },
  };
  return driver;
}

async function runCollect(args: {
  node: ReturnType<typeof collect>;
  userText: string;
  driver: ChannelDriver;
  state?: Record<string, unknown>;
  parts?: StreamPart[];
  recorder?: TraceRecorder;
}) {
  const collectNode = args.node;
  const flow = defineFlow({
    name: 'tiered-collect',
    description: 'tiered slot resolution',
    start: collectNode,
    nodes: [collectNode],
    state: {
      input: (source) => ({ ...source }),
      output: (frame) => frame,
    },
  });
  const { session, runStore, runState } = await setupDurableHarness('tiered-sess', 'tiered-run');
  runState.messages = [{ role: 'user', content: args.userText }];
  runState.activeFlow = flow.name;
  runState.activeNode = collectNode.id;
  if (args.state) {
    Object.assign(runState.state, args.state);
  }
  args.recorder?.record({
    channel: 'internal',
    type: 'node-enter',
    payload: { nodeName: collectNode.id },
  });
  const emit = (part: StreamPart) => {
    args.parts?.push(part);
    args.recorder?.record(part);
  };
  const ctx = await createRunContext({
    session,
    runState,
    runStore,
    steps: [],
    toolExecutor: new CoreToolExecutor({ tools: {} }),
    model: {} as import('ai').LanguageModel,
    emit,
  });
  const result = await runFlow(flow, runState, args.driver, ctx);
  return { result, runState, collectNode };
}

function askText(parts: StreamPart[]): string {
  return parts
    .filter((p) => p.type === 'text-delta')
    .map((p) => p.payload.delta)
    .join('');
}

function submitShapeKeys(node: ReturnType<typeof collect>, missing: string[]): string[] {
  const tool = createExtractionSubmitTool(node, missing);
  const schema = tool.input as z.ZodObject<z.ZodRawShape> | undefined;
  return schema?.shape ? Object.keys(schema.shape).sort() : [];
}

describe('tier 0 deterministic resolvers', () => {
  it('requires a complete choice and refuses one mention for multiple fields', async () => {
    const values = ['São Paulo', 'Singapore'];
    const node = collect({
      id: 'intake',
      schema: z.object({ origin: z.string(), destination: z.string() }),
      required: ['origin', 'destination'],
      resolvers: ['origin', 'destination'].map(field => ({ field, kind: 'enum_check' as const, match: 'mention' as const, values })),
      onComplete: () => ({ end: 'done' }),
    });
    const driver = spyDriver({});
    const { runState } = await runCollect({ node, userText: 'São Paulo', driver });
    expect(getCollectData(runState.state, 'intake')).toEqual({});
    expect(driver.extractionCalls).toBe(0);
    const resolve = (userText: string) => resolveDeterministicSlots(node, {
      userText, state: {}, missing: ['destination'],
    }).resolved;
    expect(resolve('to SÃO PAULO.')).toEqual({ destination: 'São Paulo' });
    expect(resolve('sing for me')).toEqual({});
    expect(resolve('not Singapore')).toEqual({});
  });

  it('range takes a single in-range number and refuses two', () => {
    const node = collect({
      id: 'intake',
      schema: z.object({ partySize: z.number() }),
      required: ['partySize'],
      resolvers: [{ field: 'partySize', kind: 'range', match: 'mention', min: 1, max: 20 }],
      onComplete: () => ({ end: 'done' }),
    });

    expect(
      resolveDeterministicSlots(node, {
        userText: 'party of 4',
        state: {},
        missing: ['partySize'],
      }).resolved,
    ).toEqual({ partySize: 4 });

    const ambiguous = resolveDeterministicSlots(node, {
      userText: 'either 4 or 8 people',
      state: {},
      missing: ['partySize'],
    });
    expect(ambiguous.resolved).toEqual({});
    expect(ambiguous.ambiguous).toEqual(['partySize']);
    for (const userText of ['at 4:30', 'order X4', '2026-12-18', '4 or 30']) {
      expect(resolveDeterministicSlots(node, { userText, state: {}, missing: ['partySize'] }).resolved).toEqual({});
    }
  });

  it('jsonpath reads input/state and skips empty', () => {
    const node = collect({
      id: 'intake',
      schema: z.object({ email: z.string() }),
      required: ['email'],
      resolvers: [{ field: 'email', kind: 'jsonpath', path: 'input.email' }],
      onComplete: () => ({ end: 'done' }),
    });

    expect(
      resolveDeterministicSlots(node, {
        userText: 'go',
        state: { [FLOW_INPUT_KEY]: { email: 'ada@example.com' } },
        missing: ['email'],
      }).resolved,
    ).toEqual({ email: 'ada@example.com' });

    expect(
      resolveDeterministicSlots(node, {
        userText: 'go',
        state: {},
        missing: ['email'],
      }).resolved,
    ).toEqual({});
  });
});

describe('tier 1 narrowed extraction schema', () => {
  it('submit tool advertises only the fields still missing this turn', () => {
    const node = collect({
      id: 'intake',
      schema: z.object({
        urgency: z.enum(URGENCY),
        partySize: z.number(),
        notes: z.string().optional(),
      }),
      required: ['urgency', 'partySize'],
      onComplete: () => ({ end: 'done' }),
    });
    expect(submitShapeKeys(node, ['partySize'])).toEqual(['partySize']);
    expect(submitShapeKeys(node, ['urgency', 'partySize'])).toEqual(['partySize', 'urgency']);
  });
});

describe('literal fields', () => {
  for (const userText of ['', 'price', 'fri']) {
    it(`rejects unsupported item and weekday values in ${JSON.stringify(userText)}`, async () => {
      const node = collect({
        id: 'intake', schema: z.object({ item: z.string(), day: z.string() }),
        verbatimFields: ['item', 'day'],
        resolvers: [{ kind: 'enum_check', match: 'mention', field: 'day', values: ['friday'] }],
        onComplete: () => ({ end: 'done' }),
      });
      const driver = spyDriver({ submit: { item: 'rice', day: 'friday' } });
      const { result, runState } = await runCollect({ node, userText, driver });
      expect(result.kind).toBe('awaitingUser');
      expect(getCollectData(runState.state, 'intake')).toEqual({});
    });
  }

  it('accepts a complete word after a partial match and a numerically equal amount', async () => {
    const node = collect({
      id: 'intake', schema: z.object({ item: z.string(), amount: z.number() }),
      verbatimFields: ['item', 'amount'], onComplete: () => ({ end: 'done' }),
    });
    const driver = spyDriver({ submit: { item: 'rice', amount: 500 } });
    const { result } = await runCollect({ node, userText: 'Price for RICE, 500.0', driver });
    expect(result.kind).toBe('ended');
  });
});

describe('tiered collect fixtures', () => {
  it('a fully-resolver-covered turn costs zero model calls and fills the fields', async () => {
    const driver = spyDriver({
      submit: { urgency: 'routine', partySize: 99 },
    });
    const node = collect({
      id: 'intake',
      schema: z.object({
        urgency: z.enum(URGENCY),
        partySize: z.number(),
        email: z.string().email(),
      }),
      required: ['urgency', 'partySize', 'email'],
      resolvers: [
        { field: 'urgency', kind: 'enum_check', match: 'mention', values: [...URGENCY] },
        { field: 'partySize', kind: 'range', match: 'mention', min: 1, max: 20 },
        { field: 'email', kind: 'jsonpath', path: 'input.email' },
      ],
      onComplete: () => ({ end: 'done' }),
    });
    const parts: StreamPart[] = [];
    const recorder = new TraceRecorder({ sessionId: 'tiered-sess', agentId: 'intake-agent' });
    const { result, runState } = await runCollect({
      node,
      userText: 'urgent, party of 4',
      driver,
      state: { [FLOW_INPUT_KEY]: { email: 'ada@example.com' } },
      parts,
      recorder,
    });

    expect(result.kind).toBe('ended');
    expect(driver.extractionCalls).toBe(0);
    expect(getCollectData(runState.state, 'intake')).toEqual({
      urgency: 'urgent',
      partySize: 4,
      email: 'ada@example.com',
    });

    const nodeSpan = recorder.finish({ text: '', toolResults: [] }).spans.find((span) => span.kind === 'node');
    expect(nodeSpan?.attributes.slotSources).toEqual({
      urgency: 'deterministic',
      partySize: 'deterministic',
      email: 'deterministic',
    });
  });

  it('drops a fabricated extracted string on a verbatim field and re-asks naming it', async () => {
    const driver = spyDriver({
      submit: { name: 'Ada Lovelace' },
      nodeId: 'name',
    });
    const node = collect({
      id: 'name',
      schema: z.object({ name: z.string().min(1) }),
      required: ['name'],
      verbatimFields: ['name'],
      onComplete: () => ({ end: 'done' }),
    });
    const parts: StreamPart[] = [];
    const { result, runState } = await runCollect({
      node,
      userText: 'my cat is named Whiskers',
      driver,
      parts,
    });

    expect(result.kind).toBe('awaitingUser');
    expect(getCollectData(runState.state, 'name').name).toBeUndefined();
    expect(askText(parts).toLowerCase()).toContain('name');
  });

  it('keeps normalised values the turn text never spells out', async () => {
    const driver = spyDriver({
      submit: { partySize: 4, date: '2026-06-12', time: '19:00' },
      nodeId: 'booking',
    });
    const node = collect({
      id: 'booking',
      schema: z.object({
        partySize: z.number(),
        date: z.string().min(1),
        time: z.string().min(1),
      }),
      required: ['partySize', 'date', 'time'],
      onComplete: () => ({ end: 'done' }),
    });
    const { result, runState } = await runCollect({
      node,
      userText: 'table for four next Friday at 7pm',
      driver,
    });

    expect(result.kind).toBe('ended');
    expect(getCollectData(runState.state, 'booking')).toEqual({
      partySize: 4,
      date: '2026-06-12',
      time: '19:00',
    });
  });

  it('an unguarded field survives on a node that guards another field', async () => {
    const driver = spyDriver({
      submit: { accountId: 'ACC-42', issue: 'Bedroom window latch broken' },
      nodeId: 'report',
    });
    const node = collect({
      id: 'report',
      schema: z.object({ accountId: z.string().min(1), issue: z.string().min(1) }),
      required: ['accountId', 'issue'],
      verbatimFields: ['accountId'],
      onComplete: () => ({ end: 'done' }),
    });
    const { result, runState } = await runCollect({
      node,
      userText: 'ACC-42 window latch, routine',
      driver,
    });

    expect(result.kind).toBe('ended');
    expect(getCollectData(runState.state, 'report')).toEqual({
      accountId: 'ACC-42',
      issue: 'Bedroom window latch broken',
    });
  });

  it('two enum matches leave the field unresolved and ask naming it', async () => {
    const driver = spyDriver({
      submit: { urgency: 'urgent' },
    });
    const node = collect({
      id: 'intake',
      schema: z.object({ urgency: z.enum(URGENCY) }),
      required: ['urgency'],
      resolvers: [{ field: 'urgency', kind: 'enum_check', match: 'mention', values: [...URGENCY] }],
      onComplete: () => ({ end: 'done' }),
    });
    const parts: StreamPart[] = [];
    const { result, runState } = await runCollect({
      node,
      userText: 'urgent or emergency — not sure',
      driver,
      parts,
    });

    expect(result.kind).toBe('awaitingUser');
    expect(driver.extractionCalls).toBe(0);
    expect(getCollectData(runState.state, 'intake').urgency).toBeUndefined();
    expect(askText(parts).toLowerCase()).toContain('urgency');
  });

  it('rehydrate copies typed resolvers onto the live collect node', () => {
    const flow = rehydrateFlow(
      {
        name: 'intake',
        description: '',
        start: 'ask',
        nodes: [
          {
            kind: 'collect',
            id: 'ask',
            schema: {
              type: 'object',
              properties: { urgency: { type: 'string' } },
              required: ['urgency'],
            },
            resolvers: [{ field: 'urgency', kind: 'enum_check', values: ['urgent'] }],
            next: { end: 'done' },
          },
        ],
      },
      { tools: () => undefined },
    );
    const node = flow.nodes[0];
    expect(node?.kind).toBe('collect');
    if (node?.kind === 'collect') {
      expect(node.resolvers).toEqual([{ field: 'urgency', kind: 'enum_check', values: ['urgent'] }]);
    }
  });
});

describe('multilingual answers', () => {
  const node = collect({
    id: 'intake',
    schema: z.object({ day: z.enum(['friday', 'sunday']) }),
    resolvers: [{
      field: 'day', kind: 'enum_check', values: ['friday', 'sunday'],
      aliases: { friday: ['viernes', 'vendredi', 'வெள்ளி', '金曜日', 'සිකුරාදා', 'الجمعة', 'sexta-feira', '休み'], sunday: ['休み'] },
    }],
    onComplete: () => ({ end: 'done' }),
  });
  for (const userText of ['VIERNES', 'සිකුරාදා', 'vendredi', 'வெள்ளி', '金曜日', 'الجمعة', 'sexta-feira']) {
    it(`maps ${userText} to the declared value without inference`, async () => {
      const driver = spyDriver({});
      const { runState } = await runCollect({ node, userText, driver });
      expect(getCollectData(runState.state, 'intake')).toEqual({ day: 'friday' });
      expect(driver.extractionCalls).toBe(0);
    });
  }
  for (const userText of ['pas vendredi', 'viernes no', '金曜日ではない', 'வெள்ளி இல்லை', 'الجمعة؟', 'Friday වෙනුවට Sunday']) {
    it(`leaves ${userText} to the model`, async () => {
      const driver = spyDriver({});
      const { runState } = await runCollect({ node, userText, driver });
      expect(driver.extractionCalls).toBe(1);
      expect(getCollectData(runState.state, 'intake')).toEqual({});
    });
  }
  it('compares equivalent Unicode spelling and respects Turkish casing', async () => {
    const city = collect({
      id: 'intake', schema: z.object({ city: z.string() }),
      resolvers: [{ field: 'city', kind: 'enum_check', locale: 'tr', values: ['İzmir', 'São Paulo'] }],
      onComplete: () => ({ end: 'done' }),
    });
    for (const [userText, expected] of [['İZMİR', 'İzmir'], ['Sa\u0303o Paulo', 'São Paulo']] as const) {
      const driver = spyDriver({});
      const { runState } = await runCollect({ node: city, userText, driver });
      expect(getCollectData(runState.state, 'intake')).toEqual({ city: expected });
      expect(driver.extractionCalls).toBe(0);
    }
  });
  it('asks for clarification on a shared translation', async () => {
    const driver = spyDriver({});
    const { runState } = await runCollect({ node, userText: '休み', driver });
    expect(getCollectData(runState.state, 'intake')).toEqual({});
    expect(driver.extractionCalls).toBe(0);
  });
  it('supports non-ASCII decimal digits without pulling a number out of a sentence', async () => {
    const count = collect({
      id: 'intake', schema: z.object({ size: z.number() }),
      resolvers: [{ field: 'size', kind: 'range', min: 1, max: 20 }],
      onComplete: () => ({ end: 'done' }),
    });
    for (const userText of ['١٢', '१२', '১২', '１２']) {
      const driver = spyDriver({});
      const { runState } = await runCollect({ node: count, driver, userText });
      expect(getCollectData(runState.state, 'intake')).toEqual({ size: 12 });
      expect(driver.extractionCalls).toBe(0);
    }
    const driver = spyDriver({});
    await runCollect({ node: count, driver, userText: 'الساعة ١٢' });
    expect(driver.extractionCalls).toBe(1);
  });
});
