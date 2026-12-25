import { openai } from '@ai-sdk/openai';
import { createRuntime, defineAgent, defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';

const tables = [
  { day: 'friday', seats: 4 },
  { day: 'saturday', seats: 8 },
];

export const booking = defineProcedure<{ day: string; guests: number; note?: string }>({
  id: 'booking',
  description: 'Reserve a restaurant table',
  stateSchema: z.object({
    day: z.enum(['friday', 'saturday', 'sunday']),
    guests: z.number().int().min(1).max(12),
    note: z.string().optional(),
  }),
  instructions:
    'Ask for the day and the number of guests. When both are known, read them back and ask the guest to confirm. Then reserve the table. It is reserved only when the action returns a reservationId, so never say so before that.',
  actions: {
    reserve: {
      description: 'Reserve the table',
      // A rule the model cannot argue with. Return true, or the reason it is blocked.
      canRun: ({ day, guests }) =>
        tables.some((table) => table.day === day && table.seats >= (guests ?? 0)) ||
        `No table for ${guests} on ${day}. Offer another day.`,
      // The guest must have had a turn since the details last changed.
      requiresConfirmation: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ reservationId: 'R-1042', ...state }),
    },
  },
});

export const host = defineAgent({
  id: 'host',
  instructions: 'You are the host of a small restaurant. Reply in the language the guest uses.',
  model: openai('gpt-6-luna'),
  procedures: [booking],
});

export const runtime = createRuntime({ agents: [host], defaultAgentId: 'host' });
