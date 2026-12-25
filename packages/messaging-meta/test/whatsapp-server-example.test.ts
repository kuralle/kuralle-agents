import { afterAll, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { InMemoryWindowStore } from '@kuralle-agents/messaging';
import { createWhatsAppServerApp } from '../examples/whatsapp-server/app.ts';
import { createWhatsAppClient } from '@kuralle-agents/messaging-meta/whatsapp';

interface GraphMessage {
  type?: string;
  text?: { body: string };
}
const sent: GraphMessage[] = [];
const graph = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as GraphMessage;
    if (body.type) sent.push(body);
    return Response.json({ messages: [{ id: `wamid.${sent.length}` }] });
  },
});
afterAll(() => graph.stop(true));

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

let streamCall = 0;
const model = new MockLanguageModelV3({
  doStream: async () => {
    streamCall += 1;
    if (streamCall === 1) {
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'How can we help? Billing, Support, or a human?' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ],
        }),
      } as never;
    }
    if (streamCall === 2) {
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'support__update', input: '{"topic":"billing"}' },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
          ],
        }),
      } as never;
    }
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: 'Could you share your billing issue?' },
          { type: 'text-end', id: 't2' },
          { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
        ],
      }),
    } as never;
  },
});

it('delivers WhatsApp webhook messages through the support procedure and replies via Graph API', async () => {
  const app = createWhatsAppServerApp({
    whatsapp: createWhatsAppClient({
      accessToken: 't',
      appSecret: 'secret',
      verifyToken: 'verify',
      phoneNumberId: 'PN1',
      baseUrl: `http://127.0.0.1:${graph.port}`,
    }),
    model,
    wabaId: 'waba',
    windowStore: new InMemoryWindowStore(),
  });
  const deliver = async (message: Record<string, unknown>) => {
    const from = sent.length;
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          field: 'messages',
          value: {
            metadata: { phone_number_id: 'PN1' },
            messages: [{ from: '15550001', timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
          },
        }],
      }],
    });
    const signature = createHmac('sha256', 'secret').update(body).digest('hex');
    const response = await app.request('/messaging/whatsapp/webhook', {
      method: 'POST',
      body,
      headers: { 'x-hub-signature-256': `sha256=${signature}` },
    });
    expect(response.status).toBe(200);
    for (let i = 0; i < 100 && sent.length === from; i++) await Bun.sleep(20);
    await Bun.sleep(50);
    return sent.slice(from);
  };

  const greeting = await deliver({ id: '1', type: 'text', text: { body: 'hi there' } });
  expect(greeting.map((m) => m.text?.body)).toEqual(['How can we help? Billing, Support, or a human?']);

  const reply = await deliver({
    id: '2',
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'billing', title: 'Billing' } },
  });
  expect(reply.map((m) => m.text?.body)).toEqual(['Could you share your billing issue?']);
});
