import { afterAll, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { InMemoryWindowStore } from '@kuralle-agents/messaging';
import { createWhatsAppServerApp } from '../examples/whatsapp-server/app.ts';
import { createWhatsAppClient } from '@kuralle-agents/messaging-meta/whatsapp';

interface GraphMessage {
  type?: string;
  text?: { body: string };
  interactive?: { action: { buttons: Array<{ reply: { title: string } }> } };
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
/** Opens the support flow, then picks no choice and extracts nothing. */
const model = new MockLanguageModelV3({
  doGenerate: async () => ({
    content: [{ type: 'text', text: '{"choice":"__none"}' }],
    finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [],
  }),
  doStream: async ({ tools }) => {
    const enter = tools?.find((tool) => tool.name === 'enter_flow');
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          ...(enter
            ? [{ type: 'tool-call', toolCallId: 'c1', toolName: 'enter_flow', input: '{"flowName":"support","reason":"help"}' } as const]
            : []),
          { type: 'finish', finishReason: { unified: enter ? 'tool-calls' : 'stop', raw: undefined }, usage },
        ],
      }),
    } as never;
  },
});

it('shows the WhatsApp example menu and routes a tap on Billing to billing', async () => {
  const app = createWhatsAppServerApp({
    whatsapp: createWhatsAppClient({
      accessToken: 't', appSecret: 'secret', verifyToken: 'verify', phoneNumberId: 'PN1',
      baseUrl: `http://127.0.0.1:${graph.port}`,
    }),
    model, wabaId: 'waba', windowStore: new InMemoryWindowStore(),
  });
  const deliver = async (message: Record<string, unknown>) => {
    const from = sent.length;
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: 'PN1' },
        messages: [{ from: '15550001', timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
      } }] }],
    });
    const signature = createHmac('sha256', 'secret').update(body).digest('hex');
    const response = await app.request('/messaging/whatsapp/webhook', {
      method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` },
    });
    expect(response.status).toBe(200);
    for (let i = 0; i < 100 && sent.length === from; i++) await Bun.sleep(20);
    await Bun.sleep(50);
    return sent.slice(from);
  };

  const menu = await deliver({ id: '1', type: 'text', text: { body: 'hi there' } });
  expect(menu).toHaveLength(1);
  expect(menu[0]?.interactive?.action.buttons.map((b) => b.reply.title)).toEqual([
    'Billing', 'Support', 'Talk to a human',
  ]);

  const reply = await deliver({
    id: '2', type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'billing', title: 'Billing' } },
  });
  expect(reply.map((message) => message.text?.body)).toEqual(['Could you share your issue?']);
});
