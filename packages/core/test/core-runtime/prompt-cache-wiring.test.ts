import { describe, expect, it } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import type { ModelMessage, SystemModelMessage } from 'ai';
import { applyPromptCache } from '../../src/runtime/promptCache.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { mockV3StreamResult } from '../helpers/mockLanguageModelV3Results.js';

const anthropic = new MockLanguageModelV3({
  provider: 'anthropic',
  modelId: 'claude-3-5-sonnet-20241022',
});
const openai = new MockLanguageModelV3({ provider: 'openai', modelId: 'gpt-4o-mini' });
const other = new MockLanguageModelV3({ provider: 'xai', modelId: 'grok-2' });
const MSGS: ModelMessage[] = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'hello' },
  { role: 'user', content: 'again' },
];

describe('applyPromptCache (provider gating)', () => {
  it('Anthropic: applies dual-namespace breakpoints; no openai providerOptions', () => {
    const out = applyPromptCache({
      model: anthropic,
      sessionId: 'sess-1',
      messages: MSGS,
      stableSystem: [{ role: 'system', content: 'sys' }],
      tools: { t: { description: 't', inputSchema: {} } } as never,
    });
    expect(out.providerOptions).toBeUndefined();
    const last = out.messages.at(-1) as {
      providerOptions?: { anthropic?: { cacheControl?: unknown }; bedrock?: { cachePoint?: unknown } };
    };
    expect(last.providerOptions?.anthropic?.cacheControl).toEqual({ type: 'ephemeral' });
    expect(last.providerOptions?.bedrock?.cachePoint).toEqual({ type: 'default' });
    expect(
      (out.system![0] as SystemModelMessage).providerOptions?.anthropic,
    ).toEqual({ cacheControl: { type: 'ephemeral' } });
    expect((MSGS.at(-1) as { providerOptions?: unknown }).providerOptions).toBeUndefined();
  });

  // Contract changed deliberately: promptCacheKey is derived from the PREFIX (stable head
  // + tool surface), not the session, so two sessions of the same agent share a cache lane.
  it('OpenAI Responses: sets a prefix-derived promptCacheKey + truncation auto, messages untouched', () => {
    const out = applyPromptCache({
      model: openai,
      sessionId: 'sess-abc',
      messages: MSGS,
    });
    expect(out.messages).toBe(MSGS);
    expect(out.providerOptions?.openai?.truncation).toBe('auto');
    // No stable head and no tools: there is no prefix to key on, so sessionId remains the
    // fallback. Keying on nothing would put every agent in one lane.
    expect(out.providerOptions?.openai?.promptCacheKey).toBe('sess-abc');
  });

  it('OpenAI Responses: keys on the PREFIX once there is a stable head', () => {
    const out = applyPromptCache({
      model: openai,
      sessionId: 'sess-abc',
      messages: MSGS,
      stableSystem: [{ role: 'system', content: 'You are Realm.' }],
    });
    expect(out.providerOptions?.openai?.promptCacheKey).not.toBe('sess-abc');
    expect(String(out.providerOptions?.openai?.promptCacheKey)).toMatch(/^kuralle-[0-9a-f]+$/);

    // A different session with the same prefix lands in the SAME lane — the whole point.
    const otherSession = applyPromptCache({
      model: openai,
      sessionId: 'sess-zzz',
      messages: MSGS,
      stableSystem: [{ role: 'system', content: 'You are Realm.' }],
    });
    expect(otherSession.providerOptions?.openai?.promptCacheKey).toBe(
      out.providerOptions?.openai?.promptCacheKey,
    );
  });

  it('Other providers: untouched (no providerOptions, no message transform)', () => {
    const out = applyPromptCache({
      model: other,
      sessionId: 'sess-1',
      messages: MSGS,
    });
    expect(out.providerOptions).toBeUndefined();
    expect(out.messages).toBe(MSGS);
  });
});

describe('provider requests', () => {
  async function send(provider: string, modelId: string) {
    const model = new MockLanguageModelV3({ provider, modelId, doStream: async () => mockV3StreamResult('hi') });
    const agent = defineAgent({ id: 'a', instructions: 'Answer concisely.', model });
    const runtime = createRuntime({ agents: [agent], defaultAgentId: agent.id });
    await runtime.run({ sessionId: 'sess-xyz', input: 'hello' });
    return model.doStreamCalls[0]!;
  }

  it('sends a prefix cache key to OpenAI', async () => {
    const call = await send('openai', 'gpt-4o-mini');
    expect(String(call.providerOptions?.openai?.promptCacheKey)).toMatch(/^kuralle-[0-9a-f]+$/);
  });

  it('marks the stable persona for Anthropic caching', async () => {
    const call = await send('anthropic', 'claude-3-5-sonnet-20241022');
    const head = call.prompt.find(message => message.role === 'system');
    expect(head?.content).toContain('Answer concisely.');
    expect(head?.providerOptions?.anthropic?.cacheControl).toEqual({ type: 'ephemeral' });
  });
});
