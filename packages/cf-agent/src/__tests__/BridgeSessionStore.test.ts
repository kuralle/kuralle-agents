import { describe, expect, it } from 'bun:test';
import type { ConversationAuditEntry } from '@kuralle-agents/core';
import { BridgeSessionStore } from '../BridgeSessionStore.js';
import type { SqlExecutor } from '../types.js';

import { Database } from 'bun:sqlite';
import { runSessionStoreCasContract } from '@kuralle-agents/core/session/testing';

function memorySql(): SqlExecutor {
  const db = new Database(':memory:');
  return ((strings: TemplateStringsArray, ...values: unknown[]) =>
    db.query(strings.join('?')).all(...values as string[])) as SqlExecutor;
}

runSessionStoreCasContract(() => new BridgeSessionStore({
  sqlExecutor: memorySql(),
  cfMessages: [],
  sessionId: 'thread-1',
  defaultAgentId: 'support',
}));

describe('BridgeSessionStore metadata', () => {
  it('round-trips durable audit metadata through orchestration storage', async () => {
    const audit: ConversationAuditEntry = {
      type: 'agent-start',
      at: '2026-08-01T00:00:00.000Z',
      sessionId: 'thread-1',
      agentId: 'support',
    };
    const store = new BridgeSessionStore({
      sqlExecutor: memorySql(),
      cfMessages: [],
      sessionId: 'thread-1',
      defaultAgentId: 'support',
    });
    const session = await store.get('thread-1');
    expect(session).not.toBeNull();
    session!.metadata = {
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      lastActiveAt: new Date('2026-08-01T00:00:01.000Z'),
      totalTokens: 12,
      totalSteps: 1,
      handoffHistory: [],
      audit: [audit],
    };

    await store.save(session!);
    const restored = await store.get('thread-1');

    expect(restored?.metadata?.audit).toEqual([audit]);
    expect(restored?.metadata?.createdAt).toEqual(new Date('2026-08-01T00:00:00.000Z'));
    expect(restored?.metadata?.lastActiveAt).toEqual(new Date('2026-08-01T00:00:01.000Z'));
  });
});
