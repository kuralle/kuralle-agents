import { serve } from '@hono/node-server';
import { createMockApi } from './api.js';
import { createMockState } from './state.js';

const port = Number(process.env.MOCK_PORT ?? 4000);
const token = process.env.SYSTEMS_API_TOKEN;
if (!token) throw new Error('SYSTEMS_API_TOKEN is required.');

serve({ fetch: createMockApi(createMockState(), token).fetch, port });
console.log(JSON.stringify({ event: 'started', app: 'mock-systems', port }));
