import { afterEach, describe, expect, test } from 'bun:test';
import { createLendingApp } from '../src/server.js';
import { DEMO, type SqliteLendingBackend } from '../src/sqlite.js';
import { conversationIdFor, makeService, type ScriptStep } from './helpers.js';

const open: SqliteLendingBackend[] = [];
afterEach(() => open.splice(0).forEach((backend) => backend.close()));

function api(steps: ScriptStep[] = []) {
  const env = makeService({ steps });
  open.push(env.backend);
  const app = createLendingApp({ ...env, token: 'right-token' });
  const call = async (path: string, body?: unknown, token = 'right-token') => {
    const response = await app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { ...env, app, call };
}

describe('HTTP API', () => {
  test('needs the right token on every /api route, and only there', async () => {
    const { app, call } = api();
    expect((await app.request('/healthz')).status).toBe(200);
    expect((await app.request('/')).status).toBe(200);
    expect((await app.request('/api/conversations')).status).toBe(401);
    for (const token of ['', 'wrong', 'right-token-and-more']) {
      expect((await call('/api/outreach/run', {}, token)).status).toBe(401);
    }
  });

  test('runs outreach, answers a message and shows what happened', async () => {
    const { call, backend } = api([{ tool: 'request_human', input: { reason: 'Wants a call' } }, { text: 'A colleague will call.' }]);
    await call('/api/outreach/run', {});
    const id = await conversationIdFor(backend, DEMO.englishPreDue.id);
    const sent = await call(`/api/conversations/${id}/messages`, { text: 'call me', messageId: '1' });
    expect(sent).toMatchObject({ status: 200, body: { reply: 'A colleague will call.' } });
    const { body } = await call(`/api/conversations/${id}`);
    expect(body.messages).toHaveLength(3);
    expect(body.toolActions).toMatchObject([{ toolName: 'request_human', messageId: '1' }]);
    expect(body.cases).toHaveLength(1);
  });

  test('explains a bad request, and hides the cause of an internal failure', async () => {
    const { call, backend } = api([{ fail: 'secret provider detail' }]);
    await call('/api/outreach/run', {});
    const id = await conversationIdFor(backend, DEMO.englishPreDue.id);
    expect((await call(`/api/conversations/${id}/messages`, 'not json')).status).toBe(400);
    expect((await call(`/api/conversations/${id}/messages`, { text: '  ', messageId: '1' })).status).toBe(400);
    expect((await call('/api/conversations/none/messages', { text: 'hi', messageId: '1' })).status).toBe(404);
    expect((await call('/api/conversations/none')).status).toBe(404);
    const failed = await call(`/api/conversations/${id}/messages`, { text: 'hi', messageId: '1' });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('secret');
  });

  test('takes a payment once per reference', async () => {
    const { call, backend } = api();
    const payment = { loanId: DEMO.hindiPostDue.loanId, amountPaise: 100_00, reference: 'R1' };
    expect((await call('/api/payments', payment)).body.duplicate).toBe(false);
    expect((await call('/api/payments', payment)).body.duplicate).toBe(true);
    expect((await call('/api/payments', { ...payment, amountPaise: 1 })).status).toBe(409);
    expect((await call('/api/payments', { ...payment, loanId: 'none', reference: 'R2' })).status).toBe(404);
    expect((await call('/api/payments', { ...payment, amountPaise: 1.5, reference: 'R3' })).status).toBe(400);
    expect((await backend.getAccount(payment.loanId, '2027-01-15'))?.amountDuePaise).toBe(1_245_000 - 100_00);
  });

  test('records who reviewed guidance, once', async () => {
    const { call, backend } = api();
    const [note] = await backend.insertProposedGuidance([{ text: 'Be brief.', citedConversationIds: ['x'], createdAt: '2027-01-15' }]);
    expect((await call(`/api/guidance/${note!.id}/approve`, {})).status).toBe(400);
    expect((await call(`/api/guidance/${note!.id}/approve`, { reviewer: 'Asha' })).body.note).toMatchObject({ status: 'approved', version: 1, reviewer: 'Asha' });
    expect((await call(`/api/guidance/${note!.id}/reject`, { reviewer: 'Asha' })).status).toBe(409);
    expect((await call('/api/guidance/none/approve', { reviewer: 'Asha' })).status).toBe(404);
  });
});
