import { openai } from '@ai-sdk/openai';
import { createRuntime, defineAgent, defineProcedure, defineTool } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { z } from 'zod';

export function openShop(model: LanguageModel = openai('gpt-6-luna')) {
  // The shop's diary. In a real shop this is your database or booking API.
  const diary = new Map<string, { customer: string; problem: string } | null>([
    ['thursday 10:00', { customer: 'Meera', problem: 'Flat tyre' }],
    ['thursday 15:00', null],
    ['friday 11:00', null],
  ]);

  const findFreeSlots = defineTool({
    name: 'find_free_slots',
    description: 'List the repair slots that are free right now.',
    input: z.object({}),
    execute: async () => ({ free: [...diary].filter(([, booking]) => !booking).map(([slot]) => slot) }),
  });

  const repairBooking = defineProcedure<{ customer: string; problem: string; slot: string }>({
    id: 'repair_booking',
    description: 'Book a bike in for a repair.',
    stateSchema: z.object({
      customer: z.string().min(1).describe('The name the customer gave'),
      problem: z.string().min(1).describe('What is wrong with the bike, in a few words'),
      slot: z.string().describe('A slot exactly as find_free_slots returned it, such as "friday 11:00"'),
    }),
    instructions:
      'Find out what is wrong, offer the free slots and ask for a name. Read the details back and ask whether you should book it. After a yes, book it. The repair is booked only once the book action returns booked: true.',
    actions: {
      book: {
        description: 'Book the repair after the customer confirms the details.',
        canRun: ({ slot }) =>
          (slot !== undefined && diary.get(slot) === null) || 'That slot is not free. Offer one from find_free_slots.',
        requiresConfirmation: true,
        effect: 'non_idempotent_write',
        completesProcedure: true,
        execute: async ({ state }) => {
          diary.set(state.slot, { customer: state.customer, problem: state.problem });
          return { booked: true, slot: state.slot };
        },
      },
    },
  });

  const agent = defineAgent({
    id: 'front-desk',
    model,
    instructions: `You are the front desk of Pedal Works, a bike repair shop.
Write like a friendly person texting: one or two short sentences.
Reply in the language of the customer's last message.
A basic service costs $40. For any other price, say the mechanic will quote after seeing the bike.`,
    tools: { find_free_slots: findFreeSlots },
    procedures: [repairBooking],
  });

  return { diary, runtime: createRuntime({ agents: [agent], defaultAgentId: 'front-desk' }) };
}
