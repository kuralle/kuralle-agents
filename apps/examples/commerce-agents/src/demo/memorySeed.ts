// Seeds each demo profile's memory once from `memory-seed.json`, and restores it on a reset.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { MemoryStore } from '../common/memory.js';
import type { MemoryFact } from '../common/types.js';

export class MemorySeeder {
  private readonly seeds: Record<string, MemoryFact[]>;

  constructor(
    seedPath: string,
    private readonly marker?: string,
  ) {
    this.seeds = existsSync(seedPath) ? (JSON.parse(readFileSync(seedPath, 'utf8')) as Record<string, MemoryFact[]>) : {};
  }

  /** Seed every profile once; the marker file makes a file-backed store keep later edits. */
  async seedAtBoot(store: MemoryStore): Promise<void> {
    if (this.marker && existsSync(this.marker)) return;
    for (const [userId, facts] of Object.entries(this.seeds)) {
      if ((await store.getFacts(userId)).length === 0) await store.upsertFacts(userId, facts);
    }
    if (this.marker) writeFileSync(this.marker, JSON.stringify({ seeded_at: new Date().toISOString() }));
  }

  async reseed(store: MemoryStore, userId: string): Promise<void> {
    const facts = this.seeds[userId];
    if (facts) await store.upsertFacts(userId, facts);
  }
}
