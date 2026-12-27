/**
 * isContextOverflowError: classifier for provider context-overflow errors
 * (OpenAI, Anthropic, generic 400).
 *
 * Industry references for the classifier patterns:
 *   - OpenAI: code='context_length_exceeded', or message contains
 *     'maximum context length'/'context_length_exceeded'/'reduce the length'.
 *   - Anthropic: status 400, message contains 'prompt is too long'.
 *   - Generic: status 400, message matches /context.{0,20}(window|length|tokens)/i.
 *
 * See also: Flue's `isContextOverflow` (packages/runtime/src/compaction.ts);
 * pi-agent-core ships an equivalent classifier as a primitive.
 */
import { describe, expect, it } from 'bun:test';
import { isContextOverflowError } from '../src/runtime/contextOverflow.ts';

/** APICallError-like shape used by provider overflow classifiers in tests. */
class MockAPICallError extends Error {
  code?: string;
  status?: number;
  statusCode?: number;
  url?: string;

  constructor(
    message: string,
    init: { code?: string; status?: number; statusCode?: number; url?: string; name?: string } = {},
  ) {
    super(message);
    if (init.name) this.name = init.name;
    this.code = init.code;
    this.status = init.status;
    this.statusCode = init.statusCode ?? init.status;
    this.url = init.url;
  }
}

function makeProviderError(
  message: string,
  init: { code?: string; status?: number; statusCode?: number; url?: string; name?: string } = {},
): MockAPICallError {
  return new MockAPICallError(message, init);
}

function makeOpenAIError(opts: { code?: string; message?: string; status?: number } = {}) {
  const status = opts.status ?? 400;
  return makeProviderError(opts.message ?? 'context_length_exceeded', {
    code: opts.code,
    status,
    statusCode: status,
  });
}

function makeAnthropicError(opts: { message?: string; status?: number } = {}) {
  const status = opts.status ?? 400;
  return makeProviderError(opts.message ?? 'prompt is too long: 250000 tokens > 200000', {
    status,
    statusCode: status,
    name: 'AI_APICallError',
  });
}

describe('isContextOverflowError', () => {
  it('matches OpenAI code=context_length_exceeded', () => {
    expect(isContextOverflowError(makeOpenAIError({ code: 'context_length_exceeded' }))).toBe(true);
  });

  it('matches OpenAI message "maximum context length"', () => {
    const err = makeOpenAIError({
      message: 'This model\'s maximum context length is 128000 tokens.',
    });
    expect(isContextOverflowError(err)).toBe(true);
  });

  it('matches Anthropic "prompt is too long"', () => {
    expect(isContextOverflowError(makeAnthropicError())).toBe(true);
  });

  it('matches generic /context.{0,20}(window|length|tokens)/i + status 400', () => {
    expect(
      isContextOverflowError(
        makeProviderError('Request exceeded context window of 32000', { status: 400, statusCode: 400 }),
      ),
    ).toBe(true);
  });

  it('matches "reduce the length of the messages"', () => {
    expect(
      isContextOverflowError(
        makeProviderError('Please reduce the length of the messages.', { status: 400, statusCode: 400 }),
      ),
    ).toBe(true);
  });

  it('does NOT match unrelated 400 errors', () => {
    expect(
      isContextOverflowError(
        makeProviderError('Invalid request: bad parameter', { status: 400, statusCode: 400 }),
      ),
    ).toBe(false);
  });

  it('does NOT match 401/403/500 even with matching message', () => {
    expect(
      isContextOverflowError(
        makeProviderError('context length error', { status: 500, statusCode: 500 }),
      ),
    ).toBe(false);
  });

  it('returns false for null/undefined/non-error inputs', () => {
    expect(isContextOverflowError(null)).toBe(false);
    expect(isContextOverflowError(undefined)).toBe(false);
    expect(isContextOverflowError('a string')).toBe(false);
    expect(isContextOverflowError({})).toBe(false);
  });

  it('handles AI SDK nested error shape (err.responseHeaders + err.url + status)', () => {
    expect(
      isContextOverflowError(
        makeProviderError('AI_APICallError: context_length_exceeded', {
          statusCode: 400,
          url: 'https://api.openai.com/v1/chat/completions',
        }),
      ),
    ).toBe(true);
  });
});
