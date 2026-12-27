import { describe, expect, it } from 'bun:test';
import type { Context } from 'hono';
import type { RunOptions, SignalDelivery } from '@kuralle-agents/core';
import { createMockRuntime } from '@kuralle-agents/core/testing';
import { createKuralleChatRouter } from '../src/index.js';

// The audit log is only worth having if it names the human who decided. The server must
// take that identity from its own auth context and never from the request body — a client
// that can name its own actor can approve as anyone.
describe('resume signal actor', () => {
  function recordingRuntime(seen: { delivery?: SignalDelivery }) {
    const mock = createMockRuntime([{ type: 'done', channel: 'client', payload: { sessionId: 's1' } }]);
    return {
      ...mock,
      run(opts: RunOptions) {
        seen.delivery = opts.signalDelivery;
        return mock.run(opts);
      },
    };
  }

  const body = {
    sessionId: 's1',
    signal: {
      signalId: 'sig-1',
      requestId: 'req-1',
      name: '__approval',
      decision: 'approve',
      actor: { id: 'attacker-claimed-admin', type: 'user' },
    },
  };

  async function post(app: ReturnType<typeof createKuralleChatRouter>): Promise<void> {
    const res = await app.request('/api/chat/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    await res.text();
  }

  it('ignores an actor supplied in the request body', async () => {
    const seen: { delivery?: SignalDelivery } = {};
    await post(createKuralleChatRouter({ runtime: recordingRuntime(seen) }));

    expect(seen.delivery?.actor).toEqual({ id: 'hono-resume', type: 'service' });
  });

  it('attributes the decision to the identity the host resolves', async () => {
    const seen: { delivery?: SignalDelivery } = {};
    await post(
      createKuralleChatRouter({
        runtime: recordingRuntime(seen),
        resolveSignalActor: (_c: Context) => ({ id: 'manager-42', type: 'user' as const }),
      }),
    );

    expect(seen.delivery?.actor).toEqual({
      id: 'manager-42',
      type: 'user',
    });
  });
});
