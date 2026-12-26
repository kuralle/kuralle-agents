import { generateText, streamText, wrapLanguageModel } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { expect, test } from 'vitest';
import { createAgentModel, oneReply } from '../src/platform/models.js';

test('every request to the agent model asks for no reasoning', async () => {
  const sent: any[] = [];
  const model = createAgentModel('key', async (_, init) => {
    sent.push(JSON.parse(init!.body as string));
    return new Response('{}', { status: 400 });
  });
  await generateText({ model, prompt: 'hello', maxRetries: 0 }).catch(() => undefined);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ model: 'gpt-6-luna', reasoning: { effort: 'none' } });
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const words = (id: string, delta: string) => [
  { type: 'text-start' as const, id },
  { type: 'text-delta' as const, id, delta },
  { type: 'text-end' as const, id },
];

async function replyFrom(parts: (ReturnType<typeof words>[number] | { type: 'tool-call'; toolCallId: string; toolName: string; input: string })[]) {
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...parts,
          { type: 'finish', usage, finishReason: { unified: 'stop', raw: undefined } },
        ]),
      },
    }),
    middleware: oneReply,
  });
  return streamText({ model, prompt: 'hello' }).text;
}

test('words written next to a tool call do not reach the reply', async () => {
  expect(await replyFrom([...words('1', 'Shall I?'), { type: 'tool-call', toolCallId: 'c', toolName: 'open_dispute', input: '{}' }])).toBe('');
});

test('a reply the model writes twice reaches the customer once', async () => {
  expect(await replyFrom([...words('1', 'Namaste!'), ...words('2', 'Namaste!')])).toBe('Namaste!');
});
