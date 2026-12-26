import { defineTool, RecoverableToolError, type ToolContext } from '@kuralle-agents/core';
import { z } from 'zod';
import type { AppDependencies } from '../platform/app.js';
import { instantOf, localTime } from '../platform/clock.js';
import type { ContactRules } from '../platform/contact-policy.js';
import type { CustomerSystem } from '../systems/customers.js';

export function customerOf(ctx: ToolContext | undefined): string {
  const customerId = ctx?.session.userId;
  if (!customerId) throw new Error('This tool needs a customer. Pass userId to runtime.run().');
  return customerId;
}

/** The key Kuralle gives this call. It stays the same when an interrupted call is retried. */
export function effectKeyOf(ctx: ToolContext | undefined): string {
  if (!ctx?.effectKey) throw new Error('This tool needs an effect key.');
  return ctx.effectKey;
}

/** The brief for a message the customer asked for. Without it, the model repeats its earlier "I will remind you". */
export const REQUESTED_MESSAGE_BRIEF =
  'The time the customer chose has come, and this is the message you promised them. Words like "tomorrow" earlier in the conversation meant now. First look up the facts you need. Then greet them, say that they had asked you to write now, and get straight to the subject given in the context, with those facts. Do not promise or schedule another reminder.';

/** Tools that let the customer decide when, and whether, they hear from the business. */
export function createContactTools(options: {
  customers: CustomerSystem;
  rules: ContactRules;
  dependencies: Pick<AppDependencies, 'now' | 'scheduleOutreach'>;
}) {
  const { customers, rules, dependencies } = options;

  return {
    schedule_message: defineTool({
      name: 'schedule_message',
      description:
        'Schedule a message to this customer at a time they asked for, for example when they say to check back tomorrow evening. A new time replaces the earlier one. Returns the scheduled time.',
      input: z.object({
        date: z.iso.date().describe('Local date, from the list of days you were given'),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
        about: z.string().describe('What to pick up again, in one sentence'),
      }),
      retryPending: true,
      execute: async ({ date, hour, minute, about }, ctx) => {
        // Otherwise a reminder that comes due can schedule itself again, every day.
        if (ctx?.wake) {
          throw new RecoverableToolError('The customer has not asked for another message. Write this one now.');
        }
        const customerId = customerOf(ctx);
        const { contact } = await customers.load(customerId);
        const runAt = instantOf(date, hour, minute, dependencies.now(), contact.timeZone);
        if (!runAt) throw new RecoverableToolError('That time has passed or is more than two weeks away. Agree another time.');
        await dependencies.scheduleOutreach({
          customerId,
          topic: 'requested_by_customer',
          messages: [
            {
              id: `requested:${customerId}:${runAt.toISOString()}`,
              reason: 'requested_by_customer',
              // The conversation history has no dates, so "tomorrow" in it would still read as tomorrow.
              details: { about, arrangedOn: localTime(dependencies.now(), contact.timeZone).date, timeNow: `${date} ${hour}:${String(minute).padStart(2, '0')}` },
              runAt,
              requestedByCustomer: true,
            },
          ],
        });
        return { scheduled: true, date, hour, minute };
      },
    }),

    change_contact_preferences: defineTool({
      name: 'change_contact_preferences',
      description:
        'Save when this customer wants to hear from us. Use it when they ask us to stop, name hours that suit them, or go through a bereavement, medical emergency or family event and need time. Set only what they asked for and null for the rest.',
      input: z.object({
        stopAutomatedMessages: z.boolean().nullable().describe('true when they want no more automated messages'),
        pausedUntil: z.iso.date().nullable().describe('First date on which we may write again'),
        preferredHours: z
          .object({ from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24) })
          .nullable()
          .describe('Local hours that suit them, for example 17 to 19'),
      }),
      retryPending: true,
      execute: async ({ stopAutomatedMessages, pausedUntil, preferredHours }, ctx) => {
        const customerId = customerOf(ctx);
        if (preferredHours && Math.max(preferredHours.from, rules.startHour) >= Math.min(preferredHours.to, rules.endHour)) {
          throw new RecoverableToolError(
            `We may start contact only between ${rules.startHour}:00 and ${rules.endHour}:00. Agree hours that overlap, or schedule one message at the time they asked for.`,
          );
        }
        const { contact } = await customers.changePreferences(
          customerId,
          {
            ...(stopAutomatedMessages !== null && { stopAutomatedMessages }),
            ...(pausedUntil !== null && { pausedUntil }),
            ...(preferredHours !== null && { preferredHours }),
          },
          effectKeyOf(ctx),
        );
        return { saved: true, preferences: contact, today: localTime(dependencies.now(), contact.timeZone).date };
      },
    }),
  };
}
