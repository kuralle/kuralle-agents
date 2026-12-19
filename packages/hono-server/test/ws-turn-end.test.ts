import { expect, it } from 'bun:test';
import { createRuntime, defineAgent, MemoryStore } from '@kuralle-agents/core';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createKuralleChatRouter, type WebSocketHandler } from '../src/index.ts';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Send one message over a socket route and return the frame types the client receives. */
async function turn(path: string, fail: 'model' | 'run' | undefined) {
  const model = new MockLanguageModelV3({
    doStream: async () => {
      if (fail === 'model') throw new Error('provider down');
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'hello' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ],
        }),
      } as never;
    },
  });
  const sessionStore = new MemoryStore();
  if (fail === 'run') sessionStore.get = async () => { throw new Error('store down'); };
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', instructions: 'Help.', model })], defaultAgentId: 'a', sessionStore,
  });
  let handler: WebSocketHandler | undefined;
  const app = createKuralleChatRouter({
    runtime: runtime as never,
    widgetWelcomeMode: 'off',
    upgradeWebSocket: (create) => async (c) => {
      handler = create(c);
      return c.body(null);
    },
  });
  await app.request(path);
  const frames: string[] = [];
  await handler!.onMessage!(
    { data: JSON.stringify({ type: 'message', message: 'hi' }) },
    { send: (data) => void frames.push(JSON.parse(data).type) },
  );
  return frames;
}

for (const path of ['/agents/chat/s1', '/ws/s1']) {
  it(`${path} ends every turn with one done, after any error`, async () => {
    expect((await turn(path, undefined)).slice(-2)).toEqual(['text-end', 'done']);
    for (const fail of ['model', 'run'] as const) {
      const frames = await turn(path, fail);
      expect(frames.filter((type) => type === 'error')).toHaveLength(1);
      expect(frames.filter((type) => type === 'done')).toHaveLength(1);
      expect(frames.at(-1)).toBe('done');
    }
  });
}
