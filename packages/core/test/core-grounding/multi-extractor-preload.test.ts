import { describe, expect, it } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { z } from 'zod';
import { defineExtractor } from '../../src/memory/extract/defineExtractor.js';
import { InMemoryExtractedValueStore } from '../../src/memory/extract/InMemoryExtractedValueStore.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import {
  extractSystemFromPrompt,
  mockV3GenerateResult,
  mockV3StreamResult,
} from '../helpers/mockLanguageModelV3Results.js';

describe('memory preload with a custom extractor', () => {
  it('shows what it saved in the system prompt of the next conversation', async () => {
    const systems: string[] = [];
    const model = new MockLanguageModelV3({
      doGenerate: async () =>
        mockV3GenerateResult(
          JSON.stringify({ 'customer-profile': { language: 'Hindi', preferredTime: 'evening' } }),
        ),
      doStream: async ({ prompt }) => {
        systems.push(extractSystemFromPrompt(prompt) ?? '');
        return mockV3StreamResult('ok');
      },
    });
    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: 'agent',
          instructions: 'Help.',
          model,
          memory: {
            extract: [
              defineExtractor({
                name: 'Customer Profile',
                instructions: 'Extract the profile.',
                schema: z.object({ language: z.string(), preferredTime: z.string() }),
              }),
            ],
            extraction: { trigger: 'each-turn', blocking: true },
            preload: { enabled: true, tokenBudget: 500 },
          },
        }),
      ],
      defaultAgentId: 'agent',
      sessionStore: new MemoryStore(),
      extractedValueStore: new InMemoryExtractedValueStore(),
    });

    await runtime.run({ sessionId: 's1', userId: 'u1', input: 'call me in the evening' });
    expect(systems[0]).not.toContain('Hindi');
    await runtime.run({ sessionId: 's2', userId: 'u1', input: 'hello again' });
    expect(systems[1]).toContain('Hindi');
    expect(systems[1]).toContain('evening');
  });
});
