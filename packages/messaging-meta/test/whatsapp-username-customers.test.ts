import { afterAll, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { InboundMessage, StatusUpdate } from '@kuralle-agents/messaging';
import type { HandlerDispatchError } from '../src/base-client.ts';
import { createWhatsAppClient } from '../src/whatsapp/index.ts';

const sent: unknown[] = [];
const graph = Bun.serve({
  port: 0,
  async fetch(request) {
    sent.push(await request.json());
    return Response.json({ messages: [{ id: 'wamid.1' }] });
  },
});
afterAll(() => graph.stop(true));

/** Deliver one signed webhook and collect what the application sees. */
async function deliver(value: Record<string, unknown>) {
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];
  const errors: HandlerDispatchError[] = [];
  const client = createWhatsAppClient({
    accessToken: 't',
    appSecret: 'secret',
    verifyToken: 'verify',
    phoneNumberId: 'PN1',
    baseUrl: `http://127.0.0.1:${graph.port}`,
    onHandlerError: (failed) => void errors.push(...failed),
  });
  client.onMessage(async (message) => void messages.push(message));
  client.onStatus(async (status) => void statuses.push(status));
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'PN1' }, ...value } }] }],
  });
  const response = await client.handleWebhook(
    new Request('http://localhost/webhook', {
      method: 'POST',
      body,
      headers: {
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`,
      },
    }),
  );
  return { client, messages, statuses, errors, response };
}

const text = (id: string, sender: Record<string, string>) => ({
  id, ...sender, timestamp: '1700000000', type: 'text', text: { body: 'hi' },
});

it('gives customers without a phone number separate threads', async () => {
  const { messages } = await deliver({
    contacts: [
      { profile: { name: 'Ann', username: 'ann' }, user_id: 'US.111' },
      { profile: { username: 'bob' }, user_id: 'US.222' },
    ],
    messages: [text('1', { from_user_id: 'US.111' }), text('2', { from_user_id: 'US.222' })],
  });
  expect(messages.map((m) => [m.threadId, m.customerId, m.from.name, m.from.phone])).toEqual([
    ['whatsapp:PN1:US.111', 'US.111', 'Ann', undefined],
    ['whatsapp:PN1:US.222', 'US.222', 'bob', undefined],
  ]);
});

it('replies to a user ID through `recipient`, and reports status on the same thread', async () => {
  const { client, messages } = await deliver({ messages: [text('1', { from_user_id: 'US.111' })] });
  const result = await client.sendText(messages[0]!.threadId, 'hello');
  expect(sent.at(-1)).toMatchObject({ recipient: 'US.111' });
  expect(sent.at(-1)).not.toHaveProperty('to');

  const { statuses } = await deliver({
    statuses: [{ id: 'wamid.1', recipient_user_id: 'US.111', status: 'read', timestamp: '1700000000' }],
  });
  expect(statuses[0]!.threadId).toBe(result.threadId);
});

it('keeps the phone number thread when Meta sends both IDs', async () => {
  const { messages } = await deliver({
    messages: [text('1', { from: '15550001111', from_user_id: 'US.111' })],
  });
  expect(messages[0]).toMatchObject({
    threadId: 'whatsapp:PN1:15550001111',
    from: { phone: '15550001111' },
  });
});

it('reports a message without a sender and still delivers the rest', async () => {
  const { messages, errors, response } = await deliver({
    messages: [text('anonymous', {}), text('known', { from: '15550001111' })],
  });
  expect(response.status).toBe(200);
  expect(messages.map((m) => m.id)).toEqual(['known']);
  expect(errors).toMatchObject([
    { kind: 'message', eventId: 'anonymous', error: { code: 'INVALID_THREAD_ID' } },
  ]);
});
