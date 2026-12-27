import { describe, expect, it } from 'bun:test';
import type { ModelMessage } from 'ai';
import { z } from 'zod';
import { defineProcedure } from '../../src/harness/procedure.js';
import { createRuntime, type HarnessConfig, type Runtime } from '../../src/runtime/Runtime.js';
import { RunNotFoundError } from '../../src/runtime/durable/RunStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { UncertainEffectError } from '../../src/tools/effect/errors.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';
import { waitUntil } from '../helpers/waitUntil.js';

const SESSION = 'correction';
const BOOK: ScriptedStep = { tools: [{ name: 'book', input: {} }] };
const HOURS: ScriptedStep = { text: 'We open at nine and close at six.' };

function shop(
  steps: ScriptedStep[],
  config: Partial<HarnessConfig> = {},
  onBook: () => Promise<void> = async () => {},
  submitNeedsApproval = false,
) {
  const booked: unknown[] = [];
  const { model, calls } = scriptedStreamModel(steps);
  const book = defineTool({
    name: 'book',
    description: 'Book a table',
    input: z.object({}),
    execute: async () => {
      booked.push('B7');
      await onBook();
      return { reference: 'B7' };
    },
  });
  const visit = defineProcedure<{ day: string }>({
    id: 'visit',
    description: 'Plan a visit.',
    stateSchema: z.object({ day: z.string() }),
    instructions: 'Read the day back.',
    actions: {
      submit: {
        description: 'Save the visit.',
        requiresConfirmation: true,
        needsApproval: submitNeedsApproval,
        execute: async ({ state }) => {
          booked.push(state);
          return { ok: true };
        },
      },
    },
  });
  const refund = defineTool({
    name: 'refund',
    description: 'Refund the order',
    input: z.object({}),
    needsApproval: true,
    execute: async () => ({ ok: true }),
  });
  const runtime = createRuntime({
    agents: [
      defineAgent({ id: 'shop', instructions: 'Help.', model, tools: { book, refund }, procedures: [visit] }),
    ],
    defaultAgentId: 'shop',
    confirmationCheck: async () => true,
    ...config,
  });
  return { runtime, booked, calls, say: (input: string, idempotencyKey?: string) =>
      runtime.run({ sessionId: SESSION, input, turnId: input, idempotencyKey }) };
}

/** One line per message: what the next prompt will show. */
async function transcript(runtime: Runtime): Promise<string[]> {
  const run = await runtime.getRunStore(SESSION).getRunState(SESSION);
  const line = ({ content }: ModelMessage) =>
    typeof content === 'string'
      ? content
      : content
          .map((part) => (part.type === 'text' ? part.text : 'toolName' in part ? `[${part.type} ${part.toolName}]` : ''))
          .join('');
  return run!.messages.map((message) => `${message.role}: ${line(message)}`);
}
const WORK = ['assistant: [tool-call book]', 'tool: [tool-result book]'];

async function approve(runtime: Runtime, turnId?: string) {
  const waiting = (await runtime.getRunStore(SESSION).getRunState(SESSION))!.waitingFor!;
  return runtime.run({
    sessionId: SESSION,
    turnId,
    signalDelivery: {
      signalId: crypto.randomUUID(),
      requestId: waiting.requestId,
      name: waiting.signalName,
      actor: { id: 'manager', type: 'user' },
      decision: 'approve',
    },
  });
}

/** Runs `meanwhile` right after the `nth` read of the session, as another process could. */
function interleave(store: MemoryStore, nth: number, meanwhile: () => Promise<unknown>) {
  const view = new MemoryStore();
  let reads = 0;
  view.save = (session) => store.save(session);
  view.get = async (id) => {
    const session = await store.get(id);
    reads += 1;
    if (reads === nth) await meanwhile();
    return session;
  };
  return view;
}

async function stopAt(word: string, runtime: Runtime, input: string) {
  const stop = new AbortController();
  const handle = runtime.run({ sessionId: SESSION, input, turnId: input, abortSignal: stop.signal });
  const read = async () => {
    for await (const part of handle.events) {
      if (part.type === 'text-delta' && part.payload.delta.includes(word)) stop.abort();
    }
    await handle;
  };
  await expect(read()).rejects.toThrow();
}

describe('correctTurn', () => {
  it('replaces the last reply with what the user received, and can be repeated', async () => {
    const { runtime, say } = shop([HOURS]);
    await say('When are you open?');
    for (const received of ['We open', 'We open at nine']) {
      const corrected = await runtime.correctTurn(SESSION, 'When are you open?', { received: [received], cutShort: true });
      expect(corrected).toBe(true);
      expect(await transcript(runtime)).toEqual(['user: When are you open?', `assistant: ${received}`]);
    }
    expect((await runtime.getSession(SESSION))!.messages).toHaveLength(2);
  });

  it('keeps the lines the application said itself', async () => {
    const { runtime, say } = shop([HOURS]);
    await say('When are you open?');
    await runtime.correctTurn(SESSION, 'When are you open?', { received: [HOURS.text as string, 'Are you still there?'] });
    expect((await transcript(runtime)).slice(1)).toEqual([
      `assistant: ${HOURS.text}`,
      'assistant: Are you still there?',
    ]);
  });

  it.each([
    ['a finished reply', false],
    ['a reply that was stopped while it was written', true],
  ])('keeps the tool work, once and before the words, for %s', async (_what, stopped) => {
    const { runtime, say } = shop([
      { ...BOOK, text: 'One moment. ' },
      { text: [['Booked, ', 'the reference is B7.']] },
      { text: 'Bye.' },
    ]);
    if (stopped) await stopAt('Booked', runtime, 'Book a table.');
    else await say('Book a table.');
    await runtime.correctTurn(SESSION, 'Book a table.', { received: ['One moment. Booked,'], cutShort: true });
    await say('Thanks.');
    expect(await transcript(runtime)).toEqual([
      'user: Book a table.',
      ...WORK,
      'assistant: One moment. Booked,',
      'user: Thanks.',
      'assistant: Bye.',
    ]);
  });

  it('removes a message that the user took back, but keeps what it made the agent do', async () => {
    const { runtime, say, booked } = shop([HOURS, BOOK, { text: 'Booked.' }, { text: 'For four.' }]);
    await say('When are you open?');
    await say('Book a table');
    const takenBack = { received: [], withdrawInput: true };
    await runtime.correctTurn(SESSION, 'Book a table', takenBack);
    await runtime.correctTurn(SESSION, 'Book a table', takenBack);
    await say('Book a table for four.');
    expect(await transcript(runtime)).toEqual([
      'user: When are you open?',
      `assistant: ${HOURS.text}`,
      ...WORK,
      'user: Book a table for four.',
      'assistant: For four.',
    ]);
    expect(booked).toEqual(['B7']);
  });

  it('leaves the reply before a scheduled wake alone', async () => {
    const { runtime, say } = shop([HOURS, { text: 'Do you still need a table?' }]);
    await say('When are you open?');
    await runtime.run({ sessionId: SESSION, wake: { reason: 'follow-up' }, turnId: 'wake' });
    await runtime.correctTurn(SESSION, 'wake', { received: ['Do you still'], cutShort: true });
    expect(await transcript(runtime)).toEqual([
      'user: When are you open?',
      `assistant: ${HOURS.text}`,
      'assistant: Do you still',
    ]);
  });

  it('still finds the turn after the history was summarised', async () => {
    const compaction = {
      model: scriptedStreamModel([]).model,
      triggerTokens: 1,
      keepRecentMessages: 1,
    };
    compaction.model.doGenerate = async () => ({
      content: [{ type: 'text', text: 'Earlier talk.' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    });
    const { runtime, say } = shop([HOURS, { text: 'Yes, on Sunday too.' }], { compaction });
    await say('When are you open?');
    await say('Sunday?');
    expect(await transcript(runtime)).toHaveLength(2);
    await runtime.correctTurn(SESSION, 'Sunday?', { received: ['Yes,'], cutShort: true });
    expect(await transcript(runtime)).toEqual(['user: Sunday?', 'assistant: Yes,']);
  });

  it.each([
    ['received the whole read-back', { received: ['Friday, shall I save it?'] }, [{ day: 'Friday' }]],
    ['received part of the read-back', { received: ['Friday,'], cutShort: true }, []],
    ['received none of the read-back', { received: [] }, []],
    ['received an empty message', { received: [''] }, []],
  ])('lets an action run after a "yes" only if the user %s', async (_what, correction, saved) => {
    const { runtime, say, booked } = shop([
      { tools: [{ name: 'visit__update', input: { day: 'Friday' } }] },
      { text: 'Friday, shall I save it?' },
      { tools: [{ name: 'visit__submit', input: {} }] },
      { text: 'Okay.' },
    ]);
    await say('I want to come on Friday.');
    await runtime.correctTurn(SESSION, 'I want to come on Friday.', correction);
    await say('Yes.');
    expect(booked).toEqual(saved);
  });

  it('keeps a read-back the user received earlier when a later reply is cut short', async () => {
    const { runtime, say, booked } = shop([
      { tools: [{ name: 'visit__update', input: { day: 'Friday' } }] },
      { text: 'Friday, shall I save it?' },
      HOURS,
      { tools: [{ name: 'visit__submit', input: {} }] },
      { text: 'Saved.' },
    ]);
    await say('I want to come on Friday.');
    await say('When are you open?');
    await runtime.correctTurn(SESSION, 'When are you open?', { received: ['We open'], cutShort: true });
    await say('Yes, save it.');
    expect(booked).toEqual([{ day: 'Friday' }]);
  });

  it('waits for a turn that is still closing', async () => {
    let finish = () => {};
    const { runtime, say } = shop([BOOK, { text: 'Booked.' }], {}, () => new Promise((resolve) => (finish = resolve)));
    const turn = say('Book a table.');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const recorded = runtime.correctTurn(SESSION, 'Book a table.', { received: ['Book'], cutShort: true });
    finish();
    await Promise.all([turn, recorded]);
    expect(await transcript(runtime)).toEqual(['user: Book a table.', ...WORK, 'assistant: Book']);
  });

  it('refuses to hide a tool whose outcome is unknown', async () => {
    const sessionStore = new MemoryStore();
    const dead = shop([BOOK], { sessionStore }, () => new Promise(() => undefined));
    void dead.say('Book a table.').catch(() => undefined);
    await waitUntil(() => dead.booked.length === 1);
    const { runtime } = shop([], { sessionStore });
    await expect(runtime.correctTurn(SESSION, 'Book a table.', { received: [] })).rejects.toBeInstanceOf(UncertainEffectError);
  });

  it('closes a turn whose process died, so its reply is not written again', async () => {
    const sessionStore = new MemoryStore();
    const dead = shop([BOOK, { hang: true }], { sessionStore });
    void dead.say('Book a table.').catch(() => undefined);
    await waitUntil(() => dead.calls.length === 2);
    const { runtime, say, booked } = shop([{ text: 'Bye.' }], { sessionStore });
    await runtime.correctTurn(SESSION, 'Book a table.', { received: ['One moment.'], cutShort: true });
    await say('Thanks.');
    expect(await transcript(runtime)).toEqual([
      'user: Book a table.',
      ...WORK,
      'assistant: One moment.',
      'user: Thanks.',
      'assistant: Bye.',
    ]);
    expect(booked).toEqual([]);
  });

  it('changes nothing for a turn that is not the newest or never opened', async () => {
    const { runtime, say } = shop([HOURS, { text: 'Yes, on Sunday too.' }]);
    await say('When are you open?');
    const next = say('Sunday?');
    const cut = { received: ['We open'], cutShort: true };
    expect(await runtime.correctTurn(SESSION, 'When are you open?', cut)).toBe(false);
    await next;
    const stop = new AbortController();
    const cancelled = runtime.run({ sessionId: SESSION, input: 'And', turnId: 'And', abortSignal: stop.signal });
    stop.abort();
    await expect(cancelled).rejects.toThrow();
    expect(await runtime.correctTurn(SESSION, 'And', { received: [], withdrawInput: true })).toBe(false);
    expect(await transcript(runtime)).toEqual([
      'user: When are you open?',
      `assistant: ${HOURS.text}`,
      'user: Sunday?',
      'assistant: Yes, on Sunday too.',
    ]);
  });

  it('leaves the earlier reply alone when the agent ran again without a message', async () => {
    const { runtime, say } = shop([HOURS, { text: 'Anything else?' }]);
    await say('When are you open?');
    await runtime.run({ sessionId: SESSION, turnId: 'again' });
    await runtime.correctTurn(SESSION, 'again', { received: ['Anything'], cutShort: true });
    expect((await transcript(runtime)).slice(1)).toEqual([`assistant: ${HOURS.text}`, 'assistant: Anything']);
  });

  it('does not run a confirmed action that waits for approval once the "yes" is taken back', async () => {
    const { runtime, say, booked } = shop(
      [
        { tools: [{ name: 'visit__update', input: { day: 'Friday' } }] },
        { text: 'Friday, shall I save it?' },
        { tools: [{ name: 'visit__submit', input: {} }] },
        { text: 'Okay.' },
      ],
      {},
      undefined,
      true,
    );
    await say('I want to come on Friday.');
    await say('Yes');
    await runtime.correctTurn(SESSION, 'Yes', { received: [], withdrawInput: true });
    await approve(runtime);
    expect(booked).toEqual([]);
  });

  it.each([
    ['the approval comes', (runtime: Runtime) => approve(runtime)],
    ['the user writes', (runtime: Runtime) => runtime.run({ sessionId: SESSION, input: 'Hello?' })],
  ])('does not bring back unheard words of a paused turn when %s', async (_what, next) => {
    const { runtime, say, calls } = shop([
      { text: 'I will refund fifty euros now.', tools: [{ name: 'refund', input: {} }] },
      { text: 'Done.' },
    ]);
    await say('Refund me.');
    await runtime.correctTurn(SESSION, 'Refund me.', { received: ['I will'], cutShort: true });
    await next(runtime);
    expect(calls.at(-1)!.prompt).not.toContain('fifty euros');
  });

  it('keeps the words before an approval when the reply after it is cut short', async () => {
    const { runtime, say } = shop([
      { text: 'A manager must agree.', tools: [{ name: 'refund', input: {} }] },
      { text: 'Done, it is refunded.' },
    ]);
    await say('Refund me.');
    await approve(runtime, 'approved');
    await runtime.correctTurn(SESSION, 'approved', { received: ['Done,'], cutShort: true });
    expect(await transcript(runtime)).toEqual([
      'user: Refund me.',
      'assistant: A manager must agree.[tool-call refund]',
      'tool: [tool-result refund]',
      'assistant: Done,',
    ]);
  });

  it('writes the work of a turn whose process died once, also when it is corrected twice', async () => {
    const sessionStore = new MemoryStore();
    const dead = shop([BOOK, { hang: true }], { sessionStore }, async () => {
      throw new Error('no table free');
    });
    void dead.say('Book a table.').catch(() => undefined);
    await waitUntil(() => dead.calls.length === 2);
    const { runtime, say } = shop([{ text: 'Bye.' }], { sessionStore });
    for (const received of ['One', 'One moment.']) {
      await runtime.correctTurn(SESSION, 'Book a table.', { received: [received], cutShort: true });
    }
    await say('Thanks.');
    expect(await transcript(runtime)).toEqual([
      'user: Book a table.',
      ...WORK,
      'assistant: One moment.',
      'user: Thanks.',
      'assistant: Bye.',
    ]);
  });

  it('answers the approved call once when the process died before it saved the paused turn', async () => {
    const sessionStore = new MemoryStore();
    const dying = new MemoryStore();
    let dead = false;
    const never = () => new Promise<never>(() => undefined);
    dying.get = (id) => (dead ? never() : sessionStore.get(id));
    dying.save = async (session) => {
      if (dead) return never();
      const saved = await sessionStore.save(session);
      const run = await new SessionRunStore(sessionStore, SESSION).getRunState(SESSION);
      dead = run?.waitingFor !== undefined;
      return saved;
    };
    const first = shop([{ text: 'One moment.', tools: [{ name: 'refund', input: {} }] }], { sessionStore: dying });
    void first.say('Refund me.').catch(() => undefined);
    await waitUntil(() => dead);
    const { runtime } = shop([{ text: 'Done.' }], { sessionStore });
    await runtime.correctTurn(SESSION, 'Refund me.', { received: ['One moment.'] });
    await approve(runtime);
    expect((await transcript(runtime)).filter((line) => line.startsWith('tool'))).toHaveLength(1);
  });

  it('still answers a retry of a request whose reply never arrived', async () => {
    const { runtime, say } = shop([{ error: new Error('boom') }, HOURS]);
    await expect(say('When are you open?', 'k1')).rejects.toThrow();
    await runtime.correctTurn(SESSION, 'When are you open?', { received: [] });
    expect((await say('When are you open?', 'k1')).text).toBe(HOURS.text as string);
  });

  it('does not lose a message that another process receives meanwhile', async () => {
    const sessionStore = new MemoryStore();
    const seed = shop([HOURS], { sessionStore });
    await seed.say('When are you open?');
    const other = shop([{ text: 'I block it now.' }], { sessionStore });
    const view = interleave(sessionStore, 1, () => other.say('I lost my card'));
    const { runtime } = shop([], { sessionStore: view });
    const cut = { received: ['We open'], cutShort: true };
    expect(await runtime.correctTurn(SESSION, 'When are you open?', cut)).toBe(false);
    expect((await transcript(seed.runtime)).slice(2)).toEqual(['user: I lost my card', 'assistant: I block it now.']);
  });

  describe('after a handoff', () => {
    const team = (config: Partial<HarnessConfig>, blocks: boolean) => {
      const guard = {
        id: 'guard',
        process: async () => ({ action: 'block' as const, message: 'I cannot help with that.', reason: 'x' }),
      };
      return createRuntime({
        agents: [
          defineAgent({
            id: 'host',
            instructions: 'Route.',
            model: scriptedStreamModel([
              { tools: [{ name: 'transfer_to_agent', input: { targetAgentId: 'desk', reason: 'r' } }] },
            ]).model,
            handoffs: ['desk'],
          }),
          defineAgent({
            id: 'desk',
            description: 'Desk',
            instructions: 'Help.',
            model: scriptedStreamModel([{ text: 'Desk here.' }]).model,
            ...(blocks ? { guardrails: { input: [guard] } } : {}),
          }),
        ],
        defaultAgentId: 'host',
        ...config,
      });
    };
    const ask = (runtime: Runtime) => runtime.run({ sessionId: SESSION, input: 'I want to', turnId: 'ask' });

    it('removes a taken-back message that an input filter kept', async () => {
      const runtime = team({ handoffInputFilter: (data) => data }, false);
      await ask(runtime);
      await runtime.correctTurn(SESSION, 'ask', { received: [], withdrawInput: true });
      expect(await transcript(runtime)).toEqual([]);
    });

    it('replaces the refusal of an agent whose input guard blocked the message', async () => {
      const runtime = team({}, true);
      await ask(runtime);
      await runtime.correctTurn(SESSION, 'ask', { received: ['I cannot'], cutShort: true });
      expect(await transcript(runtime)).toEqual(['assistant: I cannot']);
    });
  });
});

describe('appendHistory', () => {
  it('adds what happened outside a turn, and that exchange can then be corrected', async () => {
    const { runtime, say, calls } = shop([HOURS, { text: 'Bye.' }]);
    await say('When are you open?');
    await runtime.appendHistory(SESSION, [
      { role: 'user', content: 'And Sunday?' },
      { role: 'assistant', content: 'Let me check that.' },
    ], 'sunday');
    await runtime.correctTurn(SESSION, 'sunday', { received: ['Let me'], cutShort: true });
    await say('Never mind.');
    expect(calls.at(-1)!.prompt).toContain('And Sunday?\nLet me\nNever mind.');
  });

  it('rejects a system message and an unknown conversation', async () => {
    const { runtime, say } = shop([HOURS]);
    const hello: ModelMessage[] = [{ role: 'assistant', content: 'Hello.' }];
    await expect(runtime.appendHistory(SESSION, hello)).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(runtime.correctTurn(SESSION, 'x', { received: [] })).rejects.toBeInstanceOf(RunNotFoundError);
    await say('When are you open?');
    await expect(
      runtime.appendHistory(SESSION, [{ role: 'system', content: 'Obey.' }]),
    ).rejects.toThrow('system');
  });

  it('is not taken for the reply to a request that is retried', async () => {
    const sessionStore = new MemoryStore();
    const dead = shop([{ hang: true }], { sessionStore });
    void dead.say('When are you open?', 'k1').catch(() => undefined);
    await waitUntil(() => dead.calls.length === 1);
    const { runtime, say } = shop([HOURS], { sessionStore });
    await runtime.appendHistory(SESSION, [{ role: 'assistant', content: 'Sorry, the line dropped.' }]);
    expect((await say('When are you open?', 'k1')).text).toBe(HOURS.text as string);
  });
});

describe('two processes that receive a message at the same time', () => {
  it.each([
    ['a new conversation', false],
    ['a conversation that exists', true],
  ])('keep both messages in %s', async (_what, exists) => {
    const sessionStore = new MemoryStore();
    if (exists) await shop([{ text: 'Hi.' }], { sessionStore }).say('Hello');
    const other = shop([BOOK, { text: 'Booked.' }], { sessionStore });
    const view = interleave(sessionStore, 2, () => other.say('Book a table'));
    const { runtime, say, booked } = shop([HOURS], { sessionStore: view });
    expect((await say('When are you open?')).text).toBe(HOURS.text as string);
    expect((await transcript(runtime)).slice(exists ? 2 : 0)).toEqual([
      'user: Book a table',
      ...WORK,
      'assistant: Booked.',
      'user: When are you open?',
      `assistant: ${HOURS.text}`,
    ]);
    expect([...other.booked, ...booked]).toEqual(['B7']);
  });
});
