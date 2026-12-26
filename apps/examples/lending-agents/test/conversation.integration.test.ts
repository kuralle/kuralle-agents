import { afterEach, expect, test } from 'vitest';
import { postDue } from '../src/apps/post-due/index.js';
import { startHarness, type Harness, type Step } from './support.js';

let harness: Harness;
afterEach(() => harness.close());

const PATH = '/v1/conversations/CUST-2001';
const say = (messageId: string, text: string) => harness.call('POST', `${PATH}/messages`, { messageId, text });
const confirmIdentity = { tool: 'confirm_identity', input: { person: 'customer' } };
const start = async (steps: Step[]) => {
  harness = await startHarness(postDue, steps);
};
const inDays = (days: number) => new Date(Date.parse(harness.systems.today) + days * 86_400_000).toISOString().slice(0, 10);

test('the loan stays closed until the person says they are the customer', async () => {
  await start([[{ tool: 'get_loan' }], 'Kya main Vikram se baat kar rahi hoon?', [confirmIdentity], [{ tool: 'get_loan' }], '₹4,200 due hai.']);
  await say('1', 'hello?');
  expect(harness.requests).not.toContain('GET /customers/CUST-2001/loan');
  await say('2', 'haan main Vikram');
  expect(harness.requests).toContain('GET /customers/CUST-2001/loan');
});

test('someone else never opens the loan', async () => {
  await start([[{ tool: 'confirm_identity', input: { person: 'someone_else' } }], [{ tool: 'get_loan' }], 'Vikram se kahiye ki humein likhein.']);
  await say('1', 'main uska bhai hoon');
  expect(harness.requests).not.toContain('GET /customers/CUST-2001/loan');
});

test('a promise is recorded only in a turn after the one that set its details', async () => {
  harness = await startHarness(postDue, []);
  const promise = { amount: 2000, date: inDays(4) };
  await harness.close();
  await start([
    [confirmIdentity],
    [{ tool: 'promise_to_pay__update', input: promise }],
    [{ tool: 'promise_to_pay__record' }],
    '₹2,000, chaar din baad. Sahi hai?',
    [{ tool: 'promise_to_pay__record' }],
    'Darj ho gaya.',
  ]);
  await say('1', 'Vikram hoon, 2000 dunga 4 din mein');
  expect(harness.systems.promises).toEqual([]);

  await say('2', 'haan');
  expect(harness.systems.promises).toEqual([{ loanId: 'LN-601', ...promise }]);
  const followUps = await harness.database.query('SELECT reason FROM outreach ORDER BY run_at');
  expect(followUps.rows).toEqual([{ reason: 'promise_due' }, { reason: 'promise_missed' }]);
});

test('a promise the loan system refuses is not recorded', async () => {
  harness = await startHarness(postDue, []);
  const tooLate = inDays(40);
  await harness.close();
  await start([
    [confirmIdentity],
    [{ tool: 'promise_to_pay__update', input: { amount: 2000, date: tooLate } }],
    'Sahi hai?',
    [{ tool: 'promise_to_pay__record' }],
    'Itni door ki tareekh nahi ho sakti.',
  ]);
  await say('1', 'Vikram hoon');
  await say('2', 'haan');
  expect(harness.systems.promises).toEqual([]);
  expect((await harness.database.query('SELECT 1 FROM outreach')).rowCount).toBe(0);
});

test('a message sent twice is answered once', async () => {
  await start(['Namaste!']);
  const first = await say('1', 'hello');
  const second = await say('1', 'hello');
  expect(first.body).toMatchObject({ status: 'replied', reply: 'Namaste!' });
  expect(second.body).toEqual(first.body);
  const { body } = await harness.call('GET', `${PATH}/messages`);
  expect(body.messages.map((message: { text: string }) => message.text)).toEqual(['hello', 'Namaste!']);
});

test('a turn that broke off is finished on retry, without repeating what it already did', async () => {
  const dispute = { tool: 'open_dispute', input: { category: 'charge', details: 'Bank was down' } };
  await start([[confirmIdentity], [dispute], new Error('connection lost'), 'Your dispute is open.', 'By Friday.']);
  expect((await say('1', 'Vikram here, the charge is wrong')).status).toBe(500);

  expect((await say('1', 'Vikram here, the charge is wrong')).body).toMatchObject({ status: 'replied', reply: 'Your dispute is open.' });
  expect(harness.systems.disputes).toHaveLength(1);
  expect((await say('2', 'When will I hear?')).body.reply).toBe('By Friday.');
});

test('a message whose turn failed still gets its reply after the customer has written again', async () => {
  await start([new Error('connection lost'), 'Pehla.', 'Doosra.']);
  expect((await say('1', 'ek')).status).toBe(500);
  expect((await say('2', 'do')).body.reply).toBe('Doosra.');
  expect((await say('1', 'ek')).body.reply).toBe('Pehla.');
});

test('two messages at once are answered one after the other', async () => {
  await start(['Pehla.', 'Doosra.']);
  const replies = await Promise.all([say('1', 'ek'), say('2', 'do')]);
  expect(replies.map(({ body }) => body.reply).sort()).toEqual(['Doosra.', 'Pehla.']);
});

test('a person takes over, the agent stays quiet, and the agent returns afterwards', async () => {
  await start([[{ tool: 'ask_colleague_to_take_over', input: { customerAskedForAPerson: true, subject: 'something_else', reason: 'Wants a person', replyToCustomer: 'Ek colleague aapse baat karega.' } }], 'Wapas aa gayi.']);
  const handover = await say('1', 'insaan se baat karni hai');
  expect(handover.body).toMatchObject({ status: 'with_human', reply: 'Ek colleague aapse baat karega.' });
  expect(harness.systems.handoffs).toHaveLength(1);

  const meanwhile = await say('2', 'hello?');
  expect(meanwhile.body).toMatchObject({ status: 'with_human', reply: '' });

  const resumed = await harness.call('POST', `${PATH}/resume`, { resolution: 'Explained the charge.' });
  expect(resumed.status).toBe(200);
  expect((await say('3', 'ok')).body).toMatchObject({ status: 'replied', reply: 'Wapas aa gayi.' });
});

const handOver = (customerAskedForAPerson: boolean) => [
  { tool: 'ask_colleague_to_take_over', input: { customerAskedForAPerson, subject: 'finds_it_hard_to_pay', reason: 'Lost income', replyToCustomer: 'Ek colleague aapse baat karega.' } },
];

test('the agent is sent back once to help with what it can do itself', async () => {
  await start([handOver(false), 'Har mahine kitna de paayenge?', handOver(false)]);
  expect((await say('1', 'paise nahi hain')).body).toMatchObject({ status: 'replied', reply: 'Har mahine kitna de paayenge?' });
  expect((await say('2', 'pata nahi')).body.status).toBe('with_human');
});

test('a customer who asks for a person gets one, whatever the subject', async () => {
  await start([handOver(true)]);
  expect((await say('1', 'paise nahi hain, kisi se baat karwao')).body.status).toBe('with_human');
});

test('every reply comes with the grievance officer details to attach', async () => {
  await start(['Namaste!']);
  expect((await say('1', 'hello')).body.footer).toBe(postDue.footer);
});

test('requests are checked before they reach the agent', async () => {
  await start([]);
  const message = { messageId: '1', text: 'hello' };
  expect((await harness.call('POST', `${PATH}/messages`, message, 'wrong-token')).status).toBe(401);
  expect((await harness.call('POST', `${PATH}/messages`, { text: 'hello' })).status).toBe(400);
  expect((await harness.call('POST', '/v1/conversations/NOBODY/messages', message)).status).toBe(404);
  expect((await harness.call('POST', `${PATH}/outreach`, { eventId: '1', reason: 'unknown' })).status).toBe(400);
  expect((await harness.service.http.request('/health')).status).toBe(200);
});
