import { env } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { describe, expect, it } from 'vitest';
import type { TestSweepAgent } from './cf-agent-worker.js';

interface SweepEnv {
  TEST_SWEEP_AGENT: DurableObjectNamespace<TestSweepAgent>;
}

async function sweepAgent(name: string) {
  const stub = await getAgentByName((env as unknown as SweepEnv).TEST_SWEEP_AGENT, name);
  return {
    stub,
    crash: (body: { input: string; sessionId?: string }) =>
      stub.fetch('http://do/crash', { method: 'POST', body: JSON.stringify(body) }),
    sweep: async () =>
      (await (await stub.fetch('http://do/sweep')).json()) as { swept: string[]; scheduled: number },
    replies: async () => (await (await stub.fetch('http://do/replies')).json()) as string[],
  };
}

describe('run sweeper reply delivery', () => {
  it('saves the reply of a recovered run once and broadcasts it to connected clients', async () => {
    const agent = await sweepAgent('recovered');
    await agent.crash({ input: 'What do I owe?' });
    const socket = (await agent.stub.fetch('http://do/', { headers: { Upgrade: 'websocket' } })).webSocket!;
    const frames: string[] = [];
    socket.addEventListener('message', (event) => frames.push(String(event.data)));
    socket.accept();

    await agent.sweep();
    expect(await agent.replies()).toEqual(['You owe 4200.']);
    await expect.poll(() => frames.some((frame) => frame.includes('You owe 4200.'))).toBe(true);
    socket.close();

    await agent.sweep();
    expect(await agent.replies()).toEqual(['You owe 4200.']);
  });

  it('saves the reply of a run whose wait passed its deadline', async () => {
    const agent = await sweepAgent('deadline');
    await agent.crash({ input: 'wait' });
    // Recovery reaches the wait and pauses; the deadline sweep then ends the wait.
    await agent.sweep();
    expect(await agent.replies()).toEqual(['That request timed out.']);
  });

  it('does not save a blank reply', async () => {
    const agent = await sweepAgent('blank');
    await agent.crash({ input: 'blank' });
    await agent.sweep();
    expect(await agent.replies()).toEqual([]);
  });

  it("does not put another session's reply in this chat, but still offers it to the hook", async () => {
    const agent = await sweepAgent('foreign');
    await agent.crash({ input: 'What do I owe?', sessionId: 'another-session' });
    const { swept } = await agent.sweep();
    expect(swept).toEqual(['You owe 4200.']);
    expect(await agent.replies()).toEqual([]);
  });

  it('delivers other replies and schedules the next sweep when one run cannot be recovered', async () => {
    const agent = await sweepAgent('failing');
    await agent.crash({ input: 'fail', sessionId: 'broken-session' });
    await agent.crash({ input: 'wait' });
    const { scheduled } = await agent.sweep();
    expect(scheduled).toBe(1);
    expect(await agent.replies()).toEqual(['That request timed out.']);
  });
});
