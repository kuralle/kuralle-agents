import { afterEach, expect, test } from 'vitest';
import { postDue } from '../src/apps/post-due/index.js';
import { localTime } from '../src/platform/clock.js';
import { inIndia, startHarness, type Harness } from './support.js';

let harness: Harness;
afterEach(() => harness.close());

const overdue = (eventId: string) =>
  harness.call('POST', '/v1/conversations/CUST-2001/outreach', { eventId, reason: 'instalment_overdue' });
const greeting = 'Namaste, kya main Vikram se baat kar rahi hoon?';
const customer = () => harness.systems.customers.get('CUST-2001')!;

test('one event sends one message, with the grievance officer, however often it is reported', async () => {
  harness = await startHarness(postDue, [greeting], inIndia(11));
  await overdue('overdue-1');
  await overdue('overdue-1');
  await Promise.all([harness.service.outreach.runNext(), harness.service.outreach.runNext()]);
  expect(await harness.service.outreach.runNext()).toBe(false);
  expect(harness.systems.messages).toHaveLength(1);
  expect(harness.systems.messages[0]).toMatchObject({ customerId: 'CUST-2001', text: greeting, footer: postDue.footer });
});

test('a failed delivery is retried with the same words', async () => {
  harness = await startHarness(postDue, [greeting], inIndia(11));
  harness.gateway.failures = 1;
  await overdue('overdue-1');
  await harness.service.outreach.runNext();
  expect(harness.systems.messages).toEqual([]);

  harness.clock.now = inIndia(11, 10);
  await harness.service.outreach.runNext();
  expect(harness.systems.messages.map((message) => message.text)).toEqual([greeting]);
});

test('a message due at night waits for the permitted hours', async () => {
  harness = await startHarness(postDue, [greeting], inIndia(21));
  await overdue('overdue-1');
  await harness.service.outreach.runNext();
  expect(harness.systems.messages).toEqual([]);

  harness.clock.now = new Date(inIndia(8).getTime() + 86_400_000);
  await harness.service.outreach.runNext();
  expect(harness.systems.messages).toHaveLength(1);
});

test('a second message on the same day waits', async () => {
  harness = await startHarness(postDue, [greeting, greeting], inIndia(11));
  await overdue('overdue-1');
  await harness.service.outreach.runNext();
  await overdue('overdue-2');
  await harness.service.outreach.runNext();
  expect(harness.systems.messages).toHaveLength(1);
});

test('nothing is sent to a customer who stopped messages or has paid meanwhile', async () => {
  harness = await startHarness(postDue, [], inIndia(11));
  await overdue('overdue-1');
  customer().stopAutomatedMessages = true;
  await harness.service.outreach.runNext();

  customer().stopAutomatedMessages = false;
  await overdue('overdue-2');
  harness.systems.loans.get('CUST-2001')!.amountDue = 0;
  await harness.service.outreach.runNext();

  expect(harness.systems.messages).toEqual([]);
  const rows = await harness.database.query('SELECT outcome FROM outreach ORDER BY id');
  expect(rows.rows).toEqual([{ outcome: 'customer_stopped_messages' }, { outcome: 'already_paid' }]);
});

test('a reminder that comes due cannot schedule itself again', async () => {
  const reminder = (date: string) => ({ tool: 'schedule_message', input: { date, hour: 11, minute: 0, about: 'the late instalment' } });
  const now = inIndia(10);
  const day = (offset: number) => localTime(new Date(now.getTime() + offset * 86_400_000), 'Asia/Kolkata').date;
  harness = await startHarness(postDue, [[reminder(day(1))], 'Theek hai.', [reminder(day(2))], 'Aapne yaad dilane ko kaha tha.'], now);
  await harness.call('POST', '/v1/conversations/CUST-2001/messages', { messageId: '1', text: 'kal 11 baje yaad dilana' });

  harness.clock.now = new Date(inIndia(11).getTime() + 86_400_000);
  await harness.service.outreach.runNext();
  expect(harness.systems.messages.map((message) => message.text)).toEqual(['Aapne yaad dilane ko kaha tha.']);
  const planned = await harness.database.query('SELECT status FROM outreach');
  expect(planned.rows).toEqual([{ status: 'delivered' }]);
});
