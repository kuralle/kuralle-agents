import { expect, it } from 'bun:test';
import { ConversationLoop, TextDriver, createRuntime, defineAgent } from '@kuralle-agents/core';
import { createOpenAICompatRouter } from '../src/openaiCompat.js';

for (const stream of [false, true]) {
  it(`does not report a failed turn as a successful completion (stream=${stream})`, async () => {
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'desk', model: 'test/desk', instructions: 'Answer' })],
      defaultAgentId: 'desk',
      driver: new TextDriver({ modelLoop: new ConversationLoop(async () => {
        throw new Error('private provider detail');
      }) }),
    });
    const app = createOpenAICompatRouter({ runtime });
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream, messages: [{ role: 'user', content: '助けて' }] }),
    });
    const body = await response.text();
    expect(response.status).toBe(stream ? 200 : 500);
    expect(body).toContain('server_error');
    expect(body).not.toContain('private provider detail');
    expect(body).not.toContain('"finish_reason":"stop"');
  });
}
