import { config as loadEnv } from 'dotenv';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  defineTool,
  MemoryStore,
  type Runtime,
} from '@kuralle-agents/core';
import { createKuralleRouter } from '../../src/index.js';

const envPath = join(dirname(fileURLToPath(import.meta.url)), '.env');
loadEnv({ path: envPath });

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  console.error('OPENAI_API_KEY is required');
  process.exit(1);
}

const model = openai('gpt-4o-mini');

class MockReservationSystem {
  private readonly bookedTimes = new Set(['7:00 PM', '8:00 PM']);

  async checkAvailability(partySize: number, requestedTime: string) {
    await new Promise((r) => setTimeout(r, 100));
    const available = !this.bookedTimes.has(requestedTime);
    const alternatives = available
      ? []
      : ['5:00 PM', '6:00 PM', '7:00 PM', '8:00 PM', '9:00 PM', '10:00 PM'].filter(
          (t) => !this.bookedTimes.has(t),
        );
    return { available, alternatives };
  }
}

const reservationSystem = new MockReservationSystem();

const roleMessage =
  'You are a restaurant reservation assistant for La Maison, an upscale French restaurant. Be casual and friendly.';

const timeSchema = z
  .string()
  .regex(/^([5-9]|10):00 PM$/)
  .describe("Reservation time (e.g., '6:00 PM')");

const endConversation = defineTool({
  name: 'end_conversation',
  description: 'End the conversation',
  input: z.object({}),
  execute: async () => ({ done: true }),
});

const reservationProcedure = defineProcedure<{ party_size?: number; time?: string }>({
  id: 'reservation',
  description: 'Book a table at La Maison (open 5 PM to 10 PM).',
  stateSchema: z.object({
    party_size: z.number().int().min(1).max(12).optional(),
    time: timeSchema.optional(),
  }),
  instructions: 'Collect party_size and dining time, then check availability.',
  actions: {
    check_availability: {
      description: 'Check availability for the requested party size and reservation time.',
      canRun: (s) =>
        typeof s.party_size === 'number' && typeof s.time === 'string'
          ? true
          : 'Need party_size and time',
      effect: 'read',
      execute: async ({ state }) => {
        const { available, alternatives } = await reservationSystem.checkAvailability(
          state.party_size!,
          state.time!,
        );
        return {
          time: state.time,
          party_size: state.party_size,
          available,
          alternative_times: available ? [] : alternatives,
        };
      },
    },
  },
});

const agent = defineAgent({
  id: 'reservation-flow',
  name: 'Restaurant Reservation',
  instructions:
    `${roleMessage} Collect party size and requested dining time (5 PM–10 PM), check availability, and confirm or suggest alternatives.`,
  model,
  tools: {
    end_conversation: endConversation,
  },
  procedures: [reservationProcedure],
});

const sessionId = 'reservation-flow';

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: agent.id,
  sessionStore: new MemoryStore(),
  defaultModel: model,
});

function createFlowRouterManager(rt: Runtime) {
  let currentNodeName = '';
  const nodeHistory: string[] = [];
  let hasEnded = false;
  let collectedData: Record<string, unknown> = {};

  return {
    get currentNodeName() {
      return currentNodeName;
    },
    get nodeHistory() {
      return [...nodeHistory];
    },
    get hasEnded() {
      return hasEnded;
    },
    get collectedData() {
      return { ...collectedData };
    },
    async *process(input: string) {
      const handle = rt.run({ sessionId, input });
      for await (const part of handle.events) {
        if (part.type === 'node-enter') {
          currentNodeName = part.payload.nodeName;
          nodeHistory.push(part.payload.nodeName);
        }
        if (part.type === 'flow-end') {
          hasEnded = true;
        }
        if (part.type === 'text-delta') {
          yield {
            channel: part.channel,
            type: part.type,
            payload: part.payload,
          };
        }
        if (part.type === 'error') {
          yield { channel: part.channel, type: part.type, payload: part.payload };
        }
      }
      await handle;
      const session = await rt.getSession(sessionId);
      const agentState = session?.agentStates[agent.id]?.state;
      if (agentState && typeof agentState === 'object') {
        collectedData = { ...agentState };
      }
    },
  };
}

const flowManager = createFlowRouterManager(runtime);

const app = new Hono();
const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

app.route('/', createKuralleRouter({ flowManager, sessionId, upgradeWebSocket }));

const port = Number(process.env.PORT ?? 3334);
const server = serve({ fetch: app.fetch, port });

injectWebSocket(server);

console.log(`Kuralle Flow Server running at http://localhost:${port}`);
console.log(`Endpoints:`);
console.log(`  GET  /health          - Health check`);
console.log(`  GET  /info            - Flow info`);
console.log(`  GET  /flow-state      - Current flow state`);
console.log(`  POST /api/flow/chat   - Chat with flow (JSON)`);
console.log(`  POST /api/flow/stream - Stream flow response`);
console.log(`  POST /api/flow/sse    - SSE stream all parts`);
console.log(`  WS   /ws              - WebSocket for real-time streaming`);
