import { describe, expect, it } from 'bun:test';
import type { UserContent } from 'ai';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { mockV3ReplyModel } from '../helpers/mockLanguageModelV3Results.js';

const PHOTO = { type: 'file', data: 'iVBORw0KGgo=', mediaType: 'image/png' } as const;
const photo = (caption?: string): UserContent =>
  caption ? [PHOTO, { type: 'text', text: caption }] : [PHOTO];

function assistant() {
  const queries: string[] = [];
  const runtime = createRuntime({
    agents: [defineAgent({
      id: 'shop', instructions: 'Help.', model: mockV3ReplyModel('Sure.'),
      knowledge: { autoRetrieve: true },
    })],
    defaultAgentId: 'shop',
    sessionStore: new MemoryStore(),
    knowledge: {
      retriever: {
        retrieve: async (query: string) => {
          queries.push(query);
          return [];
        },
      },
    },
  });
  const say = async (input: string | UserContent) => {
    await runtime.run({ sessionId: 's', input: input as string });
    await runtime.settled();
  };
  return { say, queries };
}

describe('a turn with an image', () => {
  it('searches with its caption, not the previous question', async () => {
    const { say, queries } = assistant();
    await say('What are your opening hours?');
    await say(photo('Is this jacket waterproof?'));
    expect(queries).toEqual(['What are your opening hours?', 'Is this jacket waterproof?']);
  });

  it('does not search when it has no words', async () => {
    const { say, queries } = assistant();
    await say('What are your opening hours?');
    await say(photo());
    expect(queries).toEqual(['What are your opening hours?']);
  });
});
