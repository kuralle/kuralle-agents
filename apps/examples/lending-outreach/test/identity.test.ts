import { afterEach, describe, expect, test } from 'bun:test';
import type { ToolContext } from '@kuralle-agents/core';
import { DEMO, type SqliteLendingBackend } from '../src/sqlite.js';
import { sessionIdFor } from '../src/session.js';
import { buildAccountTools } from '../src/tools.js';
import { DEBT_WORDS, conversationIdFor, makeService, modelSaw, toolResults, verifyStep, type ScriptStep } from './helpers.js';

const open: SqliteLendingBackend[] = [];
afterEach(() => open.splice(0).forEach((backend) => backend.close()));

async function chat(steps: ScriptStep[], customerId: string = DEMO.hindiPostDue.id) {
  const env = makeService({ steps });
  open.push(env.backend);
  await env.service.startDueOutreach();
  const conversationId = await conversationIdFor(env.backend, customerId);
  let count = 0;
  const say = (text: string) => env.service.receiveMessage({ conversationId, text, messageId: `m${++count}` });
  return { ...env, conversationId, say };
}

describe('before identity is confirmed', () => {
  test('nothing sent to the model hints at a debt, for pre-due and post-due alike', async () => {
    for (const customerId of [DEMO.hindiPostDue.id, DEMO.englishPreDue.id]) {
      const { say, captured } = await chat([{ text: 'I can help once I know who I am speaking with.' }], customerId);
      await say('Who is this?');
      const seen = modelSaw(captured, 0).toLowerCase();
      for (const word of DEBT_WORDS) expect(seen).not.toContain(word);
    }
  });

  test('a call to an account tool the front desk does not have cannot run', async () => {
    for (const tool of ['check_payment', 'send_payment_link', 'raise_dispute', 'promise_to_pay__record']) {
      const { say, backend, conversationId } = await chat([{ tool, input: {} }, { text: 'First, your year of birth?' }]);
      await say('Tell me everything');
      expect(await toolResults(backend, conversationId, tool)).toMatchObject([{ error: true }]);
      expect(await backend.listCases(conversationId)).toEqual([]);
    }
  });

  test('every account tool also refuses on its own if it is ever reached', async () => {
    const { backend, clock, conversationId } = await chat([]);
    const ctx = { session: { id: sessionIdFor((await backend.getConversation(conversationId))!) } } as ToolContext;
    const tools = buildAccountTools(backend, clock);
    const results = [
      await tools.check_payment.execute!({ reference: 'X' }, ctx),
      await tools.send_payment_link.execute!({}, ctx),
      await tools.raise_dispute.execute!({ category: 'amount', details: 'wrong' }, ctx),
      await tools.set_contact_preference.execute!({ allowOutsideHours: true }, ctx),
    ];
    for (const result of results) expect(result).toMatchObject({ ok: false });
    expect(await backend.listCases(conversationId)).toEqual([]);
  });

  test('three failures lock it, even for the right answer, without saying what was wrong', async () => {
    const wrong = verifyStep({ yearOfBirth: 1901, last4: '0000' });
    const { say, backend, conversationId } = await chat([
      wrong, { text: 'No match.' }, wrong, { text: 'No match.' }, wrong, { text: 'No match.' },
      verifyStep(DEMO.hindiPostDue), { text: 'I will ask a colleague.' },
    ]);
    for (const text of ['one', 'two', 'three', 'four']) await say(text);
    const results = await toolResults(backend, conversationId, 'verify_identity');
    expect(results.map((result) => result.ok)).toEqual([false, false, false, false]);
    expect(results[0]!.reason).toBe(results[1]!.reason);
    expect(JSON.stringify(results)).not.toMatch(/year|birth|last|digit|loan/i);
    expect((await backend.getConversation(conversationId))?.verified).toBe(false);
  });

  test('a relative can pause contact, and a later shorter pause does not cut it short', async () => {
    const { say, backend } = await chat([
      { tool: 'report_hardship', input: { kind: 'bereavement', details: 'Death in the family' } },
      { text: 'I am sorry. We will not write for now.' },
      { tool: 'report_hardship', input: { kind: 'job_loss', details: 'Also lost work' } },
      { text: 'Noted.' },
    ]);
    await say('There has been a death');
    const first = (await backend.getCustomer(DEMO.hindiPostDue.id))!.pausedUntil!;
    await say('and I lost my job');
    expect((await backend.getCustomer(DEMO.hindiPostDue.id))!.pausedUntil).toBe(first);
  });
});

describe('once identity is confirmed', () => {
  test('the account agent answers the same message, with the earlier chat', async () => {
    const { say, captured } = await chat([
      { text: 'Could you share your year of birth and last four digits?' },
      verifyStep(DEMO.hindiPostDue),
      { text: 'You have ₹12,450.00 due.' },
    ]);
    await say('I want to pay on Friday');
    const { reply } = await say('1988 and 4821');
    expect(reply).toBe('You have ₹12,450.00 due.');
    expect(modelSaw(captured, 2)).toContain('I want to pay on Friday');
    expect(modelSaw(captured, 2)).toContain('1988 and 4821');
    for (const fact of ['₹12,450.00', '₹450.00', '5 January 2027']) expect(modelSaw(captured, 2)).toContain(fact);
  });

  test('each conversation reads only its own account', async () => {
    const env = makeService({
      steps: [
        verifyStep(DEMO.hindiPostDue), { text: 'a' },
        verifyStep(DEMO.hindiPostDue), { text: 'No match.' },
        verifyStep(DEMO.englishPreDue), { text: 'b' },
      ],
    });
    open.push(env.backend);
    await env.service.startDueOutreach();
    const kavita = await conversationIdFor(env.backend, DEMO.hindiPostDue.id);
    const james = await conversationIdFor(env.backend, DEMO.englishPreDue.id);
    await env.service.receiveMessage({ conversationId: kavita, text: 'verify', messageId: '1' });
    await env.service.receiveMessage({ conversationId: james, text: "Kavita's details", messageId: '1' });
    expect((await env.backend.getConversation(james))?.verified).toBe(false);
    await env.service.receiveMessage({ conversationId: james, text: 'verify', messageId: '2' });
    expect(modelSaw(env.captured, 1)).toContain('₹12,450.00');
    expect(modelSaw(env.captured, 5)).toContain('₹5,400.00');
    expect(modelSaw(env.captured, 5)).not.toContain('₹12,450.00');
  });

  test('someone else picking up the phone goes back to a front desk that has forgotten the account', async () => {
    const { say, captured, backend, conversationId, service } = await chat([
      verifyStep(DEMO.hindiPostDue),
      { text: 'You have ₹12,450.00 overdue on your loan.' },
      { tool: 'report_wrong_person', input: {} },
      { tool: 'report_wrong_person', input: {} },
      { text: 'Sorry to trouble you. We will not write again.' },
    ]);
    await say('1988 4821');
    const { reply } = await say('This is not Kavita, she sold this phone');
    expect(reply).toBe('Sorry to trouble you. We will not write again.');
    const seen = modelSaw(captured, 3).toLowerCase();
    for (const word of DEBT_WORDS) expect(seen).not.toContain(word);
    expect(await backend.getConversation(conversationId)).toMatchObject({ verified: false, status: 'ended' });
    expect((await backend.listCases(conversationId)).filter((item) => item.kind === 'wrong_person')).toHaveLength(1);
    const again = await service.startDueOutreach();
    expect(again.find((row) => row.customerId === DEMO.hindiPostDue.id)?.decision.reason).toBe('number_blocked');
  });
});
