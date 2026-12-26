import { z } from 'zod';
import type { ApiClient } from '../platform/api-client.js';
import type { Customer } from '../platform/app.js';

const customerSchema = z.object({
  customerId: z.string(),
  firstName: z.string(),
  preferredLanguage: z.string(),
  timeZone: z.string(),
  stopAutomatedMessages: z.boolean(),
  pausedUntil: z.string().nullable(),
  preferredHours: z.object({ from: z.number(), to: z.number() }).nullable(),
});

export type PreferenceChange = Partial<
  Pick<z.infer<typeof customerSchema>, 'stopAutomatedMessages' | 'pausedUntil' | 'preferredHours'>
>;

export interface CustomerSystem {
  load(customerId: string): Promise<Customer>;
  changePreferences(customerId: string, change: PreferenceChange, key: string): Promise<Customer>;
}

export function createCustomerSystem(api: ApiClient): CustomerSystem {
  return {
    load: async (customerId) => toCustomer(await api.get(`/customers/${encodeURIComponent(customerId)}`, customerSchema)),
    changePreferences: async (customerId, change, key) =>
      toCustomer(
        await api.post(`/customers/${encodeURIComponent(customerId)}/contact-preferences`, change, key, customerSchema),
      ),
  };
}

function toCustomer(record: z.infer<typeof customerSchema>): Customer {
  const { firstName, preferredLanguage, timeZone, stopAutomatedMessages, pausedUntil, preferredHours } = record;
  return { firstName, preferredLanguage, contact: { timeZone, stopAutomatedMessages, pausedUntil, preferredHours } };
}
