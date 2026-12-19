import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createInstagramClient } from '../src/instagram/index.ts';
import { createMessengerClient } from '../src/messenger/index.ts';
import { createWhatsAppClient } from '../src/whatsapp/index.ts';
import { encodeMetaThreadId, resolveMetaAddress } from '../src/thread-id.ts';

/** Stand-in for the Graph API: records what the client really puts on the wire. */
type SentBody = { to?: string; recipient?: { id: string } };
const sent: Array<{ path: string; body: SentBody }> = [];
const graph = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname.replace(/^\/v[\d.]+/, '');
    const json = request.headers.get('content-type')?.includes('json');
    sent.push({ path, body: json ? ((await request.json()) as SentBody) : {} });
    if (path.endsWith('/media')) return Response.json({ id: `media-${sent.length}` });
    return Response.json({ messages: [{ id: 'wamid.1' }], message_id: 'mid.1', recipient_id: 'x' });
  },
});
afterAll(() => graph.stop(true));
beforeEach(() => void (sent.length = 0));

const shared = {
  appSecret: 'secret',
  verifyToken: 'verify',
  baseUrl: `http://127.0.0.1:${graph.port}`,
};
const whatsapp = createWhatsAppClient({ ...shared, accessToken: 't', phoneNumberId: 'PN1' });
const messenger = createMessengerClient({ ...shared, pageAccessToken: 't', pageId: 'PAGE1' });
const instagram = createInstagramClient({ ...shared, accessToken: 't', igId: 'IG1' });

const BUTTONS = {
  type: 'buttons' as const,
  body: 'Pick',
  action: { type: 'buttons' as const, buttons: [{ id: 'a', title: 'A' }] },
};
const IMAGE = { type: 'image' as const, mimeType: 'image/png', data: 'https://example.com/a.png' };

async function inboundThread(
  client: { onMessage(handler: (message: { threadId: string }) => Promise<void>): unknown; handleWebhook(r: Request): Promise<Response> },
  payload: unknown,
): Promise<string> {
  const body = JSON.stringify(payload);
  const threads: string[] = [];
  client.onMessage(async (message: { threadId: string }) => void threads.push(message.threadId));
  await client.handleWebhook(
    new Request('http://localhost/webhook', {
      method: 'POST',
      body,
      headers: {
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`,
      },
    }),
  );
  return threads.at(-1)!;
}

const whatsappMessage = (phoneNumberId: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: phoneNumberId },
    messages: [{ id: 'm', from: '15550001111', timestamp: '1700000000', type: 'text', text: { body: 'hi' } }],
  } }] }],
});

describe('replying to an inbound thread', () => {
  it('WhatsApp sends every kind of message to the phone number', async () => {
    const thread = await inboundThread(whatsapp, whatsappMessage('PN1'));
    await whatsapp.sendText(thread, 'hello');
    await whatsapp.sendInteractive(thread, BUTTONS);
    await whatsapp.sendMedia(thread, IMAGE);
    await whatsapp.sendTemplate(thread, { name: 'n', language: { code: 'en' } });
    await whatsapp.sendReaction(thread, 'wamid.x', '👍');
    expect(sent.map((s) => [s.path, s.body.to])).toEqual(
      Array.from({ length: 5 }, () => ['/PN1/messages', '15550001111']),
    );
  });

  it('WhatsApp answers from the business number the customer wrote to', async () => {
    const thread = await inboundThread(whatsapp, whatsappMessage('PN2'));
    const result = await whatsapp.sendText(thread, 'hello');
    await whatsapp.markAsRead('m', { threadId: thread });
    expect(sent.map((s) => s.path)).toEqual(['/PN2/messages', '/PN2/messages']);
    expect(result.threadId).toBe(thread);
  });

  it('WhatsApp uploads media once per sending number', async () => {
    const file = { ...IMAGE, data: Buffer.from('png') };
    for (const to of ['whatsapp:PN1:1555', 'whatsapp:PN2:1555', 'whatsapp:PN2:1666']) {
      await whatsapp.sendMedia(to, file);
    }
    expect(sent.map((s) => s.path)).toEqual([
      '/PN1/media', '/PN1/messages', '/PN2/media', '/PN2/messages', '/PN2/messages',
    ]);
  });

  it.each([
    ['messenger', messenger, 'page', 'PAGE1', 'PSID1'],
    ['instagram', instagram, 'instagram', 'IG1', 'IGSID1'],
  ] as const)('%s sends to the customer, including typing and read receipts', async (_n, client, object, business, user) => {
    const thread = await inboundThread(client, {
      object,
      entry: [{ id: business, messaging: [{
        sender: { id: user }, recipient: { id: business }, timestamp: 1700000000000,
        message: { mid: 'm', text: 'hi' },
      }] }],
    });
    await client.sendText(thread, 'hello');
    await client.sendInteractive(thread, BUTTONS);
    await client.sendMedia(thread, IMAGE);
    await client.sendTypingIndicator(thread);
    await client.markAsRead(thread);
    expect(sent.map((s) => [s.path, s.body.recipient?.id])).toEqual(
      Array.from({ length: 5 }, () => [`/${business}/messages`, user]),
    );
  });

  it('still accepts a bare customer ID', async () => {
    const result = await whatsapp.sendText('15550001111', 'hello');
    expect(sent[0]).toMatchObject({ path: '/PN1/messages', body: { to: '15550001111' } });
    expect(result.threadId).toBe('whatsapp:PN1:15550001111');
  });
});

describe('thread IDs', () => {
  it('round-trips an address', () => {
    const address = { businessId: 'PN1', userId: '1555' };
    expect(resolveMetaAddress('whatsapp', encodeMetaThreadId('whatsapp', address), 'other')).toEqual(address);
  });

  it.each(['', 'whatsapp:PN1:', 'whatsapp::1555', 'messenger:PAGE1:PSID1', 'whatsapp:PN1:1555:x'])(
    'refuses to send to %p',
    async (to) => {
      await expect(whatsapp.sendText(to, 'hello')).rejects.toMatchObject({ code: 'INVALID_THREAD_ID' });
      expect(sent).toEqual([]);
    },
  );

  it('refuses to build a thread without a customer', () => {
    expect(() => encodeMetaThreadId('whatsapp', { businessId: 'PN1', userId: '' })).toThrow('customer ID');
  });
});
