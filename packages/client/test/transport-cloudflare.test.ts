import { describe, expect, it } from 'bun:test';
import { WebSocketServer } from 'ws';
import type { LoggedEvent } from '@kuralle-agents/core';
import { createClient, reduce } from '../src/index.js';

describe('hosted Cloudflare transport', () => {
  it('delivers the active request immediately and ignores other turns and historical snapshots', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const address = wss.address();
    if (typeof address === 'string') throw new Error('Expected TCP address.');
    let path = '';
    let complete!: () => void;
    wss.on('connection', (socket, request) => {
      path = request.url || '';
      socket.once('message', (raw) => {
        const frame = JSON.parse(String(raw)) as { type: string; id: string; init: { body: string } };
        expect(frame.type).toBe('cf_agent_use_chat_request');
        expect(JSON.parse(frame.init.body).messages[0].id).toBe('turn-a');
        socket.send(JSON.stringify({ type: 'cf_agent_use_chat_response', id: 'other', done: true }));
        complete = () => socket.send(JSON.stringify({ type: 'cf_agent_use_chat_response', id: frame.id, done: true }));
        socket.send(JSON.stringify({
          type: 'cf_agent_use_chat_response', id: frame.id,
          body: '{"type":"text-delta","delta":"streamed"}',
          done: false,
        }));
        socket.send(JSON.stringify({
          type: 'cf_agent_chat_messages',
          messages: [
            { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
            { role: 'assistant', parts: [{ type: 'text', text: 'persisted answer' }] },
          ],
        }));
      });
    });
    try {
      const client = createClient({
        kind: 'cloudflare',
        url: `http://127.0.0.1:${address.port}`,
        agentName: 'pharmacy-agent',
      });
      const session = client.sessions.attach('thread-7');
      const turn = await session.send('hello', { idempotencyKey: 'turn-a' });
      const events: LoggedEvent[] = [];
      for await (const event of turn) {
        events.push(event);
        if (event.part.type === 'text-delta') complete();
      }
      await turn.result();
      const text = reduce(events).blocks
        .filter((block) => block.kind === 'assistant')
        .map((block) => block.text)
        .join('');
      expect(path).toBe('/agents/pharmacy-agent/thread-7');
      expect(text).toBe('streamed');
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});

it('delivers an approval to the named Durable Object and never asserts an actor', async () => {
  let body: unknown;
  let path = '';
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(request) {
      path = new URL(request.url).pathname;
      body = await request.json();
      return Response.json({ response: '承認済み' });
    },
  });
  try {
    const client = createClient({ kind: 'cloudflare', url: server.url.origin, agentName: 'store' });
    const session = client.sessions.attach('thread');
    const turn = await session.respond([{
      decision: 'approve', actor: { id: 'untrusted', type: 'user' }, requestId: 'pay',
    }], { idempotencyKey: 'approval-event' });
    expect((await turn.result()).text).toBe('承認済み');
    expect(path).toBe('/agents/store/thread/resume');
    expect(body).toEqual({
      signalId: 'approval-event', requestId: 'pay', decision: 'approve', name: '__approval',
    });
  } finally {
    server.stop(true);
  }
});
