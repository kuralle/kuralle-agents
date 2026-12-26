import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, factsExtractor, InMemoryExtractedValueStore, MemoryStore } from '../../src/index.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { ExtractedValueStore } from '../../src/memory/extract/store.js';
import {
  mockV3GenerateResult,
  mockV3StreamResult,
  streamTextCaptureFromDoStream,
} from '../helpers/mockLanguageModelV3Results.js';

const FACT = 'Prefers evening calls';
const warn = spyOn(console, 'warn');
beforeEach(() => {
  warn.mockClear();
});

function startProcess(userId: string, extractedValueStore?: ExtractedValueStore) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async () => mockV3GenerateResult(JSON.stringify({ facts: { facts: [FACT] } })),
    doStream: async (options) => {
      prompts.push(JSON.stringify(streamTextCaptureFromDoStream(options)));
      return mockV3StreamResult('ok');
    },
  });
  const runtime = createRuntime({
    agents: ['a', 'b'].map((id) =>
      defineAgent({
        id,
        instructions: 'Help.',
        model,
        memory: {
          extract: [factsExtractor()],
          extraction: { trigger: 'each-turn', blocking: true },
          preload: { enabled: true, tokenBudget: 500 },
        },
      }),
    ),
    defaultAgentId: 'a',
    sessionStore: new MemoryStore(),
    extractedValueStore,
  });
  return { prompts, run: (sessionId: string) => runtime.run({ sessionId, userId, input: 'evening calls' }) };
}

describe('a runtime without extractedValueStore', () => {
  // The user's real directory is what must stay untouched, so look there, for an id nobody else has.
  const userId = `test-${crypto.randomUUID()}`;
  const sharedDirectory = join(homedir(), '.kuralle', 'extracted', 'user', userId);
  afterEach(() => {
    rmSync(sharedDirectory, { recursive: true, force: true });
  });

  it('keeps facts to itself and writes nothing to the home directory', async () => {
    const first = startProcess(userId);
    await first.run('s1');
    await first.run('s2');
    expect(first.prompts[1]).toContain(FACT);

    const second = startProcess(userId);
    await second.run('s3');
    expect(second.prompts[0]).not.toContain(FACT);
    expect(existsSync(sharedDirectory)).toBe(false);
  });

  it('warns once that the facts will not survive a restart', () => {
    startProcess(userId);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('extractedValueStore');
    startProcess(userId, new InMemoryExtractedValueStore());
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
