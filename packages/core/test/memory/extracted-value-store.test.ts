import { afterAll, describe, expect, it } from 'bun:test';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { ExtractedValueStore } from '../../src/memory/extract/store.js';
import { InMemoryExtractedValueStore } from '../../src/memory/extract/InMemoryExtractedValueStore.js';
import { FileExtractedValueStore } from '../../src/memory/extract/FileExtractedValueStore.js';

function conform(name: string, makeStore: () => ExtractedValueStore): void {
  describe(`ExtractedValueStore conformance: ${name}`, () => {
    it('round-trips save/load/delete and isolates owners', async () => {
      const store = makeStore();
      expect(await store.load('user', 'u1', 'facts')).toBeNull();
      const now = new Date().toISOString();
      await store.save({ slug: 'facts', scope: 'user', value: { items: ['coffee'] }, updatedAt: now }, 'u1');
      await store.save({ slug: 'facts', scope: 'user', value: { items: ['tea'] }, updatedAt: now }, 'u2');
      const loaded = await store.load('user', 'u1', 'facts');
      expect(loaded?.value).toEqual({ items: ['coffee'] });
      await store.delete('user', 'u1', 'facts');
      expect(await store.load('user', 'u1', 'facts')).toBeNull();
      expect((await store.load('user', 'u2', 'facts'))?.value).toEqual({ items: ['tea'] });
    });
  });
}

conform('InMemory', () => new InMemoryExtractedValueStore());

const roots: string[] = [];
conform('File', () => {
  const rootDir = path.join(
    os.tmpdir(),
    `kuralle-ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  roots.push(rootDir);
  return new FileExtractedValueStore({ rootDir });
});

afterAll(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
