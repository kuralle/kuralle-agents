/**
 * The adapters against the real client classes. A hand-written double holds its commands as own
 * properties and takes any arguments, so it passes where node-redis and ioredis fail.
 *
 * The contract runs need a server: set `REDIS_URL`. The first test does not.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { runSessionStoreCasContract, runSessionStoreContract } from '@kuralle-agents/core/session/testing';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { fromIORedis, fromNodeRedis } from '../adapters.js';
import type { RedisClientLike } from '../RedisSessionStore.js';

const REDIS_URL = process.env.REDIS_URL;

it('reaches the commands of a client that keeps them on its prototype', async () => {
  const nodeRedis = createClient({ url: 'redis://127.0.0.1:1' });
  await expect(fromNodeRedis(nodeRedis as never).get('s')).rejects.toThrow('The client is closed');

  const ioredis = new Redis({ lazyConnect: true });
  ioredis.disconnect();
  await expect(fromIORedis(ioredis as never).get('s')).rejects.toThrow('Connection is closed');
});

if (REDIS_URL) {
  const nodeRedis = createClient({ url: REDIS_URL });
  await nodeRedis.connect();
  const ioredis = new Redis(REDIS_URL);
  afterAll(async () => {
    await nodeRedis.disconnect();
    ioredis.disconnect();
  });

  for (const [name, adapt, client] of [
    ['node-redis', fromNodeRedis, nodeRedis],
    ['ioredis', fromIORedis, ioredis],
  ] as const) {
    const createStore = () =>
      adapt(client as unknown as RedisClientLike, { prefix: `test:${crypto.randomUUID()}` });

    describe(`${name} against a real Redis`, () => {
      runSessionStoreContract(createStore);
      runSessionStoreCasContract(createStore);

      it('deletes the audit entries with the session', async () => {
        const store = createStore();
        await store.appendAuditEntry('s', {
          at: new Date().toISOString(), sessionId: 's', conversationId: 'c',
          type: 'handoff', from: 'a', to: 'b', reason: 'r',
        });
        expect(await store.listAuditEntries('s')).toHaveLength(1);
        await store.delete('s');
        expect(await store.listAuditEntries('s')).toEqual([]);
      });
    });
  }
}
