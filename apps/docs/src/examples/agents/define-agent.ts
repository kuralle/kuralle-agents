import { openai } from '@ai-sdk/openai';
import { defineAgent, defineProcedure, defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const model = openai('gpt-6-luna');

// Conversation only
export const chatAgent = defineAgent({
  id: 'chat',
  instructions: 'You are a helpful assistant.',
  model,
});

// With a tool
const lookup = defineTool({
  name: 'lookup',
  description: 'Look up a product by ID',
  input: z.object({ id: z.string() }),
  retryPending: true, // Safe to repeat, because it only reads.
  execute: async ({ id }) => ({ name: `Product ${id}`, price: 49.99 }),
});

export const catalogAgent = defineAgent({
  id: 'catalog',
  instructions: 'Answer product questions using the lookup tool.',
  model,
  tools: { lookup },
});

// With a procedure
const returns = defineProcedure<{ orderId: string; reason: string }>({
  id: 'returns',
  description: 'Return a delivered order',
  stateSchema: z.object({
    orderId: z.string().min(1),
    reason: z.enum(['damaged', 'late', 'wrong_item']),
  }),
  instructions: 'Ask for the order id and the reason, then open the return.',
  actions: {
    open: {
      description: 'Open the return',
      completesProcedure: true,
      execute: async ({ state }) => ({ returnId: `RET-${state.orderId}` }),
    },
  },
});

export const returnsAgent = defineAgent({
  id: 'returns-desk',
  instructions: 'You help customers return orders.',
  model,
  procedures: [returns],
});
