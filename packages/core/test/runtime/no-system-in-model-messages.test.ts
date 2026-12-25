import { describe, expect, it } from 'bun:test';
import type { ModelMessage } from 'ai';
import { compactMessages } from '../../src/runtime/compaction.js';
import {
  assertNoSystemRoleInModelMessages,
  hasSystemRoleInModelMessages,
} from '../../src/runtime/modelMessagesGuard.js';
import { mockV3SummarizerModel } from '../helpers/mockLanguageModelV3Results.js';

function turn(index: number, padding = 400): ModelMessage[] {
  return [
    { role: 'user', content: `question ${index} ${'x'.repeat(padding)}` },
    { role: 'assistant', content: `answer ${index} ${'y'.repeat(padding)}` },
  ];
}

describe('no system role in model message array', () => {
  it('compactMessages never returns role system in messages', async () => {
    const model = mockV3SummarizerModel('User is Jane; ordered cake #42.');
    const messages: ModelMessage[] = [];
    for (let index = 0; index < 20; index += 1) {
      messages.push(...turn(index));
    }

    const result = await compactMessages({
      messages,
      model,
      config: { triggerTokens: 100, keepRecentMessages: 6 },
    });

    expect(result.compacted).toBe(true);
    if (!result.compacted) return;
    expect(hasSystemRoleInModelMessages(result.messages)).toBe(false);
    assertNoSystemRoleInModelMessages(result.messages, 'compactMessages');
  });
});
