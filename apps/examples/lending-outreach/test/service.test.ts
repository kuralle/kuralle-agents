import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposeGuidance } from '../src/learning.js';
import { DEMO, type SqliteLendingBackend } from '../src/sqlite.js';
import { openingTemplate } from '../src/templates.js';
import { rupeesToPaise } from '../src/types.js';
import { MockLanguageModelV3 } from 'ai/test';
import {
  IST_0759, IST_0800, IST_1000, IST_1230, IST_1859, IST_1900,
  conversationIdFor, makeService, modelSaw, mutableClock, toolResults, verifyStep, type ScriptStep,
} from './helpers.js';

const open: SqliteLendingBackend[] = [];
afterEach(() => open.splice(0).forEach((backend) => backend.close()));

function setup(options: Parameters<typeof makeService>[0] = {}) {
  const env = makeService(options);
  open.push(env.backend);
  return env;
}

async function chat(steps: ScriptStep[], customerId: string = DEMO.hindiPostDue.id) {
  const time = mutableClock();
  const env = setup({ steps, clock: time.clock });
  await env.service.startDueOutreach();
  const conversationId = await conversationIdFor(env.backend, customerId);
  let count = 0;
  const say = (text: string) => env.service.receiveMessage({ conversationId, text, messageId: `m${++count}` });
  const reasonNow = async () =>
    (await env.service.startDueOutreach()).find((row) => row.customerId === customerId)?.decision.reason;
  return { ...env, time, conversationId, say, reasonNow };
}

const day = (date: string) => new Date(`${date}T10:00:00+05:30`);

describe('starting contact', () => {
  test('starts whoever is due with the approved template, and nothing the second time', async () => {
    const { backend, service } = setup();
    const first = await service.startDueOutreach();
    const started = Object.fromEntries(first.filter((row) => row.conversationId).map((row) => [row.customerId, row.campaign]));
    expect(started).toEqual({
      [DEMO.hindiPreDue.id]: 'pre_due',
      [DEMO.englishPreDue.id]: 'pre_due',
      [DEMO.hindiPostDue.id]: 'post_due',
      [DEMO.hinglishPostDue.id]: 'post_due',
      [DEMO.leadHi.id]: 'sales',
      [DEMO.leadEn.id]: 'sales',
      [DEMO.leadOverdue.id]: 'post_due',
    });
    const blocked = Object.fromEntries(first.filter((row) => !row.conversationId).map((row) => [row.customerId, row.decision.reason]));
    expect(blocked).toEqual({
      [DEMO.openPromise.id]: 'open_promise',
      [DEMO.disputed.id]: 'open_dispute',
      [DEMO.bereavement.id]: 'paused',
      [DEMO.optedOut.id]: 'opted_out',
    });
    const meera = await backend.listMessages(await conversationIdFor(backend, DEMO.hindiPreDue.id));
    expect(meera.map((message) => message.text)).toEqual([openingTemplate('pre_due', 'hi')]);

    expect((await service.startDueOutreach()).filter((row) => row.conversationId)).toEqual([]);
  });

  test('two runs at the same moment contact each customer once', async () => {
    const { backend, service } = setup();
    await Promise.all([service.startDueOutreach(), service.startDueOutreach()]);
    const customers = (await backend.listConversations()).filter((row) => row.status === 'open').map((row) => row.customerId);
    expect(new Set(customers).size).toBe(customers.length);
    expect(customers).toHaveLength(7);
  });

  test('only between 08:00 and 19:00 India time', async () => {
    const startedAt = async (now: Date) => {
      const { service } = setup({ clock: () => now });
      return (await service.startDueOutreach()).filter((row) => row.conversationId).length;
    };
    expect(await startedAt(IST_0759)).toBe(0);
    expect(await startedAt(IST_0800)).toBe(7);
    expect(await startedAt(IST_1859)).toBe(7);
    expect(await startedAt(IST_1900)).toBe(0);
  });

  test('a blocked customer is counted once a day however often cron runs', async () => {
    const { backend, service } = setup();
    for (let run = 0; run < 5; run += 1) await service.startDueOutreach();
    expect((await backend.computeAnalytics()).blockedByReason).toMatchObject({ open_dispute: 1, paused: 1 });
  });
});

describe('contacting a customer again', () => {
  test('a silent customer is contacted the next day, at most three times in a week', async () => {
    const { service, time } = await chat([]);
    const outcomes: Array<string | undefined> = [];
    for (const date of ['2027-01-16', '2027-01-17', '2027-01-18', '2027-01-22']) {
      time.set(day(date));
      const row = (await service.startDueOutreach()).find((item) => item.customerId === DEMO.hindiPostDue.id)!;
      outcomes.push(row.conversationId ? 'contacted' : row.decision.reason);
    }
    expect(outcomes).toEqual(['contacted', 'contacted', 'contact_cap', 'contacted']);
  });

  test('a chat in progress is not interrupted', async () => {
    const { say, time, reasonNow } = await chat([{ text: 'Hello.' }]);
    time.set(new Date('2027-01-15T13:00:00.000Z'));
    await say('I am here');
    time.set(day('2027-01-16'));
    expect(await reasonNow()).toBe('active_conversation');
  });

  test('a lead is not messaged again unless they asked, and then on that date', async () => {
    const { say, time, service } = await chat(
      [{ tool: 'schedule_follow_up', input: { date: '2027-01-25' } }, { text: 'Talk on the 25th.' }],
      DEMO.leadEn.id,
    );
    await say('Ask me on the 25th');
    const contacted = async (date: string) => {
      time.set(day(date));
      return (await service.startDueOutreach()).filter((row) => row.conversationId && row.campaign === 'sales').map((row) => row.customerId);
    };
    expect(await contacted('2027-01-20')).toEqual([]);
    expect(await contacted('2027-01-25')).toEqual([DEMO.leadEn.id]);
    expect(await contacted('2027-01-27')).toEqual([]);
  });

  test('replying to an old chat reopens it, and identity must be confirmed again', async () => {
    const { say, time, service, backend, conversationId, captured } = await chat([
      verifyStep(DEMO.hindiPostDue), { text: 'You have ₹12,450.00 due.' }, { text: 'Please confirm who you are.' },
    ]);
    await say('1988 4821');
    await backend.reportHardship({
      conversationId, kind: 'other', details: 'pause so no new chat opens',
      pausedUntil: day('2027-03-01').toISOString(), createdAt: IST_1000.toISOString(),
    });
    time.set(day('2027-01-20'));
    await service.startDueOutreach();
    expect(await backend.getConversation(conversationId)).toMatchObject({ status: 'ended', verified: false });
    await say('hello again');
    expect(await backend.getConversation(conversationId)).toMatchObject({ status: 'open', verified: false });
    expect(modelSaw(captured, -1)).not.toContain('12,450');
  });
});

describe('what the customer asks for is honoured', () => {
  test('stop means no message from any campaign', async () => {
    const { say, reasonNow, time, backend, conversationId } = await chat([
      { tool: 'stop_contact', input: {} }, { text: 'We will stop.' },
    ]);
    await say('Stop messaging me');
    time.set(day('2027-02-20'));
    expect(await reasonNow()).toBe('stopped');
    expect((await backend.listCases(conversationId)).map((item) => item.kind)).toEqual(['stop_contact']);
  });

  test('hours to avoid need both ends, and nothing is claimed as saved otherwise', async () => {
    const { say, backend, conversationId, time, reasonNow } = await chat([
      { tool: 'set_contact_preference', input: { avoidFromHour: 12 } }, { text: 'Until when?' },
      { tool: 'set_contact_preference', input: { avoidFromHour: 12, avoidToHour: 14 } }, { text: 'Saved.' },
    ]);
    await say('Not after 12');
    expect(await toolResults(backend, conversationId, 'set_contact_preference')).toMatchObject([{ ok: false }]);
    await say('until 2');
    time.set(new Date(IST_1230.getTime() + 2 * 86_400_000));
    expect(await reasonNow()).toBe('avoided_time');
  });
});

describe('replying', () => {
  test('a repeated message returns the stored reply without calling the model', async () => {
    const { service, conversationId, captured } = await chat([{ text: 'Hello.' }]);
    const message = { conversationId, text: 'hi', messageId: 'same' };
    expect(await service.receiveMessage(message)).toEqual({ reply: 'Hello.', duplicate: false });
    expect(await service.receiveMessage(message)).toEqual({ reply: 'Hello.', duplicate: true });
    expect(captured).toHaveLength(1);
    await expect(service.receiveMessage({ ...message, text: 'other' })).rejects.toMatchObject({ status: 409 });
  });

  test('the same message arriving twice at once is answered once', async () => {
    const { service, conversationId, captured } = await chat([{ text: 'Hello.' }]);
    const message = { conversationId, text: 'hi', messageId: 'same' };
    const replies = await Promise.all([service.receiveMessage(message), service.receiveMessage(message)]);
    expect(replies.map((item) => item.reply)).toEqual(['Hello.', 'Hello.']);
    expect(captured).toHaveLength(1);
  });

  test('a message id used in another conversation never returns that conversation’s reply', async () => {
    const { service, backend, conversationId } = await chat([{ text: 'For Kavita.' }, { text: 'For James.' }]);
    const james = await conversationIdFor(backend, DEMO.englishPreDue.id);
    await service.receiveMessage({ conversationId, text: 'hi', messageId: 'same' });
    expect((await service.receiveMessage({ conversationId: james, text: 'hi', messageId: 'same' })).reply).toBe('For James.');
  });

  test('a message whose reply failed is answered on retry, and finished writes are not repeated', async () => {
    const { service, backend, conversationId, captured } = await chat([
      { tool: 'request_human', input: { reason: 'Wants a call' } },
      { fail: 'provider down' },
      { text: 'A colleague will call.' },
    ]);
    const message = { conversationId, text: 'call me', messageId: 'm1' };
    await expect(service.receiveMessage(message)).rejects.toThrow('provider down');
    expect(await service.receiveMessage(message)).toEqual({ reply: 'A colleague will call.', duplicate: false });
    expect(await backend.listCases(conversationId)).toHaveLength(1);
    const texts = (await backend.listMessages(conversationId)).slice(1).map((item) => item.text);
    expect(texts).toEqual(['call me', 'A colleague will call.']);
    expect(modelSaw(captured, -1).split('call me')).toHaveLength(2);
  });

  test('a failure after identity was confirmed is retried by the account agent', async () => {
    const { service, conversationId } = await chat([
      verifyStep(DEMO.hindiPostDue), { fail: 'provider down' }, { text: 'Thank you.' },
    ]);
    const message = { conversationId, text: '1988 4821', messageId: 'm1' };
    await expect(service.receiveMessage(message)).rejects.toThrow('provider down');
    expect((await service.receiveMessage(message)).reply).toBe('Thank you.');
  });

  test('the agent is told which script the customer uses, even after a message of only digits', async () => {
    const { say, captured } = await chat([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    await say('Bhai kaun?');
    await say('1988 4821');
    await say('ठीक है');
    expect(modelSaw(captured, 0)).toContain('writes in Latin letters');
    expect(modelSaw(captured, 1)).toContain('writes in Latin letters');
    expect(modelSaw(captured, 2)).toContain('writes in Devanagari');
    expect(modelSaw(captured, 2)).not.toContain('writes in Latin letters');
  });

  test('an unknown conversation is refused', async () => {
    const { service } = setup();
    await expect(service.receiveMessage({ conversationId: 'none', text: 'hi', messageId: 'm' })).rejects.toMatchObject({ status: 404 });
  });

  test('a restarted process carries on with the transcript and the right agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lending-'));
    const path = join(dir, 'new-folder', 'lending.sqlite');
    try {
      const first = makeService({ path, steps: [verifyStep(DEMO.hindiPostDue), { text: 'What got in the way?' }] });
      await first.service.startDueOutreach();
      const conversationId = await conversationIdFor(first.backend, DEMO.hindiPostDue.id);
      await first.service.receiveMessage({ conversationId, text: '1988 4821', messageId: 'a' });
      first.backend.close();

      const second = setup({ path, steps: [{ text: 'I see.' }] });
      expect((await second.service.receiveMessage({ conversationId, text: 'My salary was late', messageId: 'b' })).reply).toBe('I see.');
      expect(modelSaw(second.captured, 0)).toContain('What got in the way?');
      expect(modelSaw(second.captured, 0)).toContain('₹12,450.00');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('promise to pay', () => {
  const promise = (amountRupees: number, payBy = '2027-01-20') => ({
    tool: 'promise_to_pay__update', input: { amountRupees, payBy, method: 'upi' },
  });
  const record = { tool: 'promise_to_pay__record', input: {} };
  const live = async (backend: SqliteLendingBackend) =>
    (await backend.listPromises(DEMO.hindiPostDue.loanId)).filter((row) => row.status === 'open').map((row) => row.amountPaise / 100);

  test('is blocked in the turn that gives the details and recorded after the customer agrees', async () => {
    const { say, backend, reasonNow, time } = await chat([
      verifyStep(DEMO.hindiPostDue), promise(5000), record, { text: '5000 by UPI on 20 January?' }, record, { text: 'Recorded.' },
    ]);
    await say('1988 4821, 5000 on the 20th by UPI');
    expect(await live(backend)).toEqual([]);
    await say('yes');
    expect(await live(backend)).toEqual([5000]);
    time.set(day('2027-01-18'));
    expect(await reasonNow()).toBe('open_promise');
  });

  test('a reply that says recorded when nothing was is replaced, and the next yes records it', async () => {
    const { say, backend } = await chat([
      verifyStep(DEMO.hindiPostDue), promise(5000), record, { text: 'Sahi hai?' },
      { text: '[promise_recorded] Record ho gaya.' }, record, { text: '[promise_recorded] Record ho gaya.' },
    ]);
    expect((await say('1988 4821, 5000 on the 20th')).reply).toBe('Sahi hai?');
    const { reply } = await say('haan');
    expect(await live(backend)).toEqual([]);
    expect(reply).toBe('Aapka payment ka vaada abhi record nahi hua hai: ₹5,000.00, 2027-01-20. Kya main ise record kar doon?');
    expect((await say('haan kar do')).reply).toBe('[promise_recorded] Record ho gaya.'); // True this time, so it stands.
    expect(await live(backend)).toEqual([5000]);
  });

  test('is refused above the amount due or too far ahead, then can be corrected', async () => {
    const { say, backend, conversationId } = await chat([
      verifyStep(DEMO.hindiPostDue), promise(20_000), { text: 'ok?' },
      record, { text: 'Too much.' },
      promise(5000, '2027-02-20'), { text: 'ok?' },
      record, { text: 'Too late.' },
      promise(5000), { text: 'ok?' },
      record, { text: 'Recorded.' },
    ]);
    for (const text of ['20000', 'yes', '5000 in february', 'yes', '20 January then', 'yes']) await say(text);
    expect((await toolResults(backend, conversationId, 'promise_to_pay__record')).map((row) => row.ok)).toEqual([false, false, true]);
    expect(await live(backend)).toEqual([5000]);
  });

  test('can be changed and changed back', async () => {
    const { say, backend } = await chat([
      verifyStep(DEMO.hindiPostDue),
      ...[5000, 3000, 5000].flatMap((amount) => [promise(amount), { text: 'ok?' }, record, { text: 'Recorded.' }]),
    ]);
    for (const text of ['5000', 'yes', 'make it 3000', 'yes', 'no, 5000', 'yes']) await say(text);
    expect(await live(backend)).toEqual([5000]);
  });

  test('is kept as soon as enough is paid, and broken when the date passes', async () => {
    const { backend, service, conversationId, time, reasonNow } = await chat([]);
    const base = { conversationId, loanId: DEMO.hindiPostDue.loanId, payBy: '2027-01-20', method: 'upi' as const, createdAt: IST_1000.toISOString() };
    await backend.recordPromise({ ...base, amountPaise: rupeesToPaise(1000) });
    await backend.recordLenderPayment({ loanId: base.loanId, amountPaise: rupeesToPaise(1000), reference: 'A', paidAt: day('2027-01-16').toISOString() });
    await backend.recordPromise({ ...base, amountPaise: rupeesToPaise(2000), createdAt: day('2027-01-17').toISOString() });
    time.set(day('2027-01-21'));
    await service.startDueOutreach();
    expect((await backend.listPromises(base.loanId)).map((row) => row.status)).toEqual(['kept', 'broken']);
    expect(await reasonNow()).toBe('active_conversation'); // The broken promise made them due again.
  });
});

describe('a request to stop', () => {
  test('covers everyone who shares the phone, for good', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lending-'));
    try {
      const path = join(dir, 'shared.sqlite');
      const { service, backend } = setup({ path, steps: [{ tool: 'stop_contact', input: {} }, { text: 'Stopped.' }] });
      const raw = new Database(path);
      raw.run('UPDATE customers SET phone = (SELECT phone FROM customers WHERE id = ?) WHERE id = ?', [DEMO.hindiPostDue.id, DEMO.englishPreDue.id]);
      raw.close();
      await service.startDueOutreach();
      const conversationId = await conversationIdFor(backend, DEMO.hindiPostDue.id);
      await service.receiveMessage({ conversationId, text: 'stop for ever', messageId: '1' });
      for (const { id } of [DEMO.hindiPostDue, DEMO.englishPreDue]) {
        expect((await backend.getCustomer(id))?.contactStopped).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('what a reply claims', () => {
  const NOT_DONE = 'Yeh abhi nahi hua hai. Kya main ise abhi kar doon?';

  test('an invented case or a stop that never happened is replaced; a real one stands', async () => {
    const { say } = await chat([
      { text: '[colleague_or_case] Your case is 8527.' },
      { text: '[contact_stopped] We have stopped.' },
      { tool: 'stop_contact', input: {} }, { text: '[contact_stopped] [colleague_or_case] Stopped.' },
    ]);
    expect((await say('waive it')).reply).toBe(NOT_DONE);
    expect((await say('stop')).reply).toBe(NOT_DONE);
    expect((await say('stop!')).reply).toBe('[contact_stopped] [colleague_or_case] Stopped.');
  });

  test('the front desk never names a promise, even to deny one', async () => {
    const { say } = await chat([{ text: '[promise_recorded] Your promise is recorded.' }]);
    expect((await say('hello')).reply).toBe(NOT_DONE);
  });

  test('a promised update is replaced by the case id to ask with', async () => {
    const { say, backend, conversationId } = await chat([
      { tool: 'request_human', input: { reason: 'Wants a call' } }, { text: '[colleague_or_case] [later_update] We will update you.' },
    ]);
    const { reply } = await say('call me');
    expect(reply).toContain((await backend.listCases(conversationId))[0]!.id);
    expect(reply).toContain('update nahi bhej');
  });

  test('a reply that cannot be read is not sent, and a retry answers', async () => {
    const { service, conversationId } = await chat([{ text: 'CHECK FAILS' }, { text: 'Hello.' }]);
    const message = { conversationId, text: 'hi', messageId: 'm1' };
    await expect(service.receiveMessage(message)).rejects.toThrow('check unavailable');
    expect((await service.receiveMessage(message)).reply).toBe('Hello.');
  });
});

describe('payments', () => {
  test('a repeated claim opens one case, and a traced payment is found', async () => {
    const claim = { tool: 'check_payment', input: { reference: ' utr9 ' } };
    const { say, backend, conversationId } = await chat([
      verifyStep(DEMO.hindiPostDue), claim, { text: 'Sent for tracing.' }, claim, { text: 'Still tracing.' }, claim, { text: 'Found it.' },
    ]);
    await say('I paid, UTR9');
    await say('check again');
    expect((await backend.listCases(conversationId)).map((item) => item.kind)).toEqual(['payment_claim']);
    await backend.recordLenderPayment({ loanId: DEMO.hindiPostDue.loanId, amountPaise: 100_00, reference: 'UTR9', paidAt: IST_1000.toISOString() });
    await say('and now?');
    expect((await toolResults(backend, conversationId, 'check_payment')).map((row) => row.found)).toEqual([false, false, true]);
  });

  test('a payment made mid-chat changes the amount the agent is given', async () => {
    const { say, backend, captured } = await chat([verifyStep(DEMO.hindiPostDue), { text: 'What happened?' }, { text: 'Thank you.' }]);
    await say('1988 4821');
    expect(modelSaw(captured, -1)).toContain('₹12,450.00');
    await backend.recordLenderPayment({ loanId: DEMO.hindiPostDue.loanId, amountPaise: 5000_00, reference: 'C', paidAt: IST_1000.toISOString() });
    await say('Done');
    expect(modelSaw(captured, -1)).toContain('₹7,450.00');
    expect(modelSaw(captured, -1)).not.toContain('₹12,450.00');
  });

  test('a payment is counted once across repeated conversations', async () => {
    const { backend, service, time } = await chat([]);
    time.set(day('2027-01-16'));
    await service.startDueOutreach();
    await backend.recordLenderPayment({ loanId: DEMO.hindiPostDue.loanId, amountPaise: 500_00, reference: 'B', paidAt: day('2027-01-17').toISOString() });
    const { slices } = await backend.computeAnalytics();
    expect(slices.reduce((sum, slice) => sum + slice.amountCollectedAfterContactPaise, 0)).toBe(500_00);
    expect(slices.find((slice) => slice.campaign === 'post_due')?.keepRate).toBeNull();
  });
});

describe('sales', () => {
  test('an enquiry waits for confirmation, and a changed one updates it', async () => {
    const details = (amountRupees: number) => ({
      tool: 'lead__update',
      input: { productId: 'personal-lite', amountRupees, monthlyIncomeRupees: 80_000, employment: 'salaried', consentToContact: true },
    });
    const submit = { tool: 'lead__submit', input: {} };
    const { say, backend } = await chat([
      details(100_000), submit, { text: 'ok?' }, submit, { text: 'Submitted.' }, details(150_000), { text: 'ok?' }, submit, { text: 'Updated.' },
    ], DEMO.leadEn.id);
    await say('1 lakh please');
    expect(await backend.listLeads()).toEqual([]);
    for (const text of ['yes', 'make it 1.5 lakh', 'yes']) await say(text);
    expect((await backend.listLeads()).map((lead) => lead.amountPaise / 100)).toEqual([150_000]);
  });
});

describe('guidance', () => {
  test('reaches only new conversations, only after approval, and never the front desk', async () => {
    const { backend, service, say, time, captured } = await chat([
      verifyStep(DEMO.hindiPostDue), { text: 'one' }, { text: 'two' },
      { text: 'front desk' }, verifyStep(DEMO.hindiPostDue), { text: 'three' },
    ]);
    await backend.insertProposedGuidance([{ text: 'Offer the payment link early.', citedConversationIds: ['x'], createdAt: IST_1000.toISOString() }]);
    await say('1988 4821');
    const [note] = await backend.listGuidance();
    await backend.resolveGuidance({ id: note!.id, status: 'approved', reviewer: 'Asha', resolvedAt: IST_1000.toISOString() });
    await say('hello');
    expect(JSON.stringify(captured)).not.toContain('payment link early');

    time.set(day('2027-01-17'));
    await service.startDueOutreach();
    const next = await conversationIdFor(backend, DEMO.hindiPostDue.id);
    await service.receiveMessage({ conversationId: next, text: 'hi', messageId: '1' });
    expect(modelSaw(captured, -1)).not.toContain('payment link early');
    await service.receiveMessage({ conversationId: next, text: '1988 4821', messageId: '2' });
    expect(modelSaw(captured, -1)).toContain('payment link early');
  });

  test('a proposed note that cites a conversation it was not shown is dropped', async () => {
    const { backend, clock, say, conversationId } = await chat([{ tool: 'request_human', input: { reason: 'Wants a call' } }, { text: 'ok' }]);
    await say('call me');
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ notes: [
          { text: 'Offer a colleague sooner.', conversationIds: [conversationId, 'invented'] },
          { text: 'Based on nothing at all.', conversationIds: ['invented'] },
        ] }) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
        warnings: [],
      }),
    });
    const notes = await proposeGuidance({ backend, model, clock });
    expect(notes).toMatchObject([{ text: 'Offer a colleague sooner.', citedConversationIds: [conversationId], status: 'proposed' }]);
  });
});
