import { beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { z } from 'zod';
import { defineExtractor } from '../../src/memory/extract/defineExtractor.js';
import { InMemoryExtractedValueStore } from '../../src/memory/extract/InMemoryExtractedValueStore.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import type { RunStore } from '../../src/runtime/durable/RunStore.js';
import type { RunState } from '../../src/runtime/durable/types.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { mockV3GenerateResult, mockV3StreamResult } from '../helpers/mockLanguageModelV3Results.js';
import { VersionedRunStore } from '../helpers/versionedRunStore.js';

const SESSION = 'overlap';
const warn = spyOn(console, 'warn');
beforeEach(() => {
  warn.mockClear();
});

/** Extraction and replies both wait until the test lets them continue. */
function gatedModel() {
  const extractions: Array<() => void> = [];
  let holdReply: Promise<void> | undefined;
  let replying = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      await new Promise<void>((resolve) => extractions.push(resolve));
      return mockV3GenerateResult(JSON.stringify({ language: { value: 'Hindi' } }));
    },
    doStream: async () => {
      replying += 1;
      await holdReply;
      return mockV3StreamResult(`Reply ${replying}`);
    },
  });
  return {
    model,
    extractions,
    replies: () => replying,
    holdReplies() {
      let release!: () => void;
      holdReply = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
}

function startRuntime({ sessionStore, runStore }: { sessionStore: MemoryStore; runStore?: RunStore }) {
  const gate = gatedModel();
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model: gate.model,
        memory: {
          extract: [
            defineExtractor({
              name: 'Language',
              instructions: 'Extract the language.',
              schema: z.object({ value: z.string() }),
            }),
          ],
          extraction: { trigger: 'each-turn', blocking: false },
        },
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore,
    runStore,
    extractedValueStore: new InMemoryExtractedValueStore(),
  });
  const send = (input: string) => runtime.run({ sessionId: SESSION, userId: 'u1', input });
  const readRun = async () =>
    (await (runStore ?? new SessionRunStore(sessionStore, SESSION)).getRunState(SESSION))!;
  return { gate, runtime, send, readRun };
}

const stores: Array<[string, () => { sessionStore: MemoryStore; runStore?: RunStore }]> = [
  ['a versioned run store', () => ({ sessionStore: new MemoryStore(), runStore: new VersionedRunStore() })],
  ['the session run store', () => ({ sessionStore: new MemoryStore() })],
];

describe.each(stores)('background extraction that overlaps the next turn, on %s', (_name, build) => {
  const start = () => startRuntime(build());

  it('keeps the messages and the count of a later turn when the older extraction ends last', async () => {
    const { gate, runtime, send, readRun } = start();
    await send('one');
    await until(() => gate.extractions.length === 1);
    await send('two');
    await until(() => gate.extractions.length === 2);

    gate.extractions[1]!();
    while ((await readRun()).lastExtractedMessageCount !== 4) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    gate.extractions[0]!();
    await runtime.settled();

    const run = await readRun();
    expect(run.messages.map((message) => message.content)).toEqual(['one', 'Reply 1', 'two', 'Reply 2']);
    expect(run.lastExtractedMessageCount).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not disturb a turn that is still running', async () => {
    const { gate, runtime, send, readRun } = start();
    await send('one');
    await until(() => gate.extractions.length === 1);

    const release = gate.holdReplies();
    const second = send('two');
    await until(() => gate.replies() === 2);
    gate.extractions[0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    expect((await second).text).toBe('Reply 2');
    await until(() => gate.extractions.length === 2);
    gate.extractions[1]!();
    await runtime.settled();

    const run = await readRun();
    expect(run.messages.map((message) => message.content)).toEqual(['one', 'Reply 1', 'two', 'Reply 2']);
    expect(run.lastExtractedMessageCount).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });
});

it('does not fail a turn that starts while the count is being saved', async () => {
  let onRead: (() => void) | undefined;
  /** A database with latency: a save lands a little after it was sent. */
  class SlowRunStore extends VersionedRunStore {
    override async getRunState(runId: string) {
      const state = await super.getRunState(runId);
      onRead?.();
      return state;
    }
    override async putRunState(state: RunState) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return super.putRunState(state);
    }
  }
  const { gate, runtime, send, readRun } = startRuntime({
    sessionStore: new MemoryStore(),
    runStore: new SlowRunStore(),
  });
  await send('one');
  await until(() => gate.extractions.length === 1);

  const reading = new Promise<void>((resolve) => {
    onRead = resolve;
  });
  gate.extractions[0]!();
  await reading;
  expect((await send('two')).text).toBe('Reply 2');
  await until(() => gate.extractions.length === 2);
  gate.extractions[1]!();
  await runtime.settled();
  expect((await readRun()).messages).toHaveLength(4);
});
