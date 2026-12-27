import { env } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { describe, expect, it } from 'vitest';
import type { TestCallAgent } from './cf-agent-worker.js';

interface CallEnv {
  TEST_CALL_AGENT: DurableObjectNamespace<TestCallAgent>;
}

async function desk(name: string) {
  const stub = await getAgentByName((env as unknown as CallEnv).TEST_CALL_AGENT, name);
  const post = async (path: string, body: object) => {
    const response = await stub.fetch(`http://do${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return ((await response.json()) as { response: string }).response;
  };
  return {
    chat: (message: string) => post('/chat', { message }),
    call: (said: string, heard?: string) => post('/call', { said, heard }),
  };
}

describe('a turn run through getRuntime()', () => {
  it('continues the chat, and the chat continues it with only what the caller heard', async () => {
    const { chat, call } = await desk('one-conversation');
    const first = await chat('I am Ana.');
    expect(await call('Who am I?', 'You are')).toBe(
      `[user: I am Ana. | assistant: ${first} | user: Who am I?]`,
    );
    expect(await chat('Say it again.')).toBe(
      `[user: I am Ana. | assistant: ${first} | user: Who am I? | assistant: You are | user: Say it again.]`,
    );
  });

  it('waits for a chat turn that is still running', async () => {
    const { chat, call } = await desk('one-at-a-time');
    const replies = await Promise.all([chat('From the chat.'), call('From the call.')]);
    expect(replies.join()).not.toContain('two turns');
    expect(replies.some((reply) => reply.includes('From the chat.') && reply.includes('From the call.'))).toBe(true);
  });
});
