import { describe, expect, it } from 'bun:test';
import {
  asStreamPartSource,
  drainSSEFrames,
  harnessToUIMessageStream,
} from '@kuralle-agents/core/testing';
import { createUIMessageStreamResponse } from 'ai';

async function canonicalFrames(): Promise<Array<Record<string, unknown>>> {
  const response = createUIMessageStreamResponse({
    stream: harnessToUIMessageStream(asStreamPartSource(), { sessionId: 's1' }),
  });
  return drainSSEFrames(response.body!);
}

describe('cf-agent emits the canonical UIMessageStream wire', () => {
  it('reports HITL and safety parts to the client', async () => {
    const types = (await canonicalFrames()).map(frame => String(frame.type));

    // Each of these was structurally unreportable on Cloudflare before.
    expect(types).toContain('data-kuralle-interactive');
    expect(types).toContain('data-kuralle-safety');
    expect(types).toContain('data-kuralle-outcome');
    expect(types).toContain('data-kuralle-control');
  });

  it('names data parts so a KuralleUIMessage-typed client matches them', async () => {
    const dataTypes = (await canonicalFrames())
      .map(frame => String(frame.type))
      .filter(type => type.startsWith('data-'));

    // `data-handoff` compiles against a loose client and silently matches
    // nothing against a typed one — the worst of both.
    expect(dataTypes.length).toBeGreaterThan(0);
    for (const type of dataTypes) {
      expect(type.startsWith('data-kuralle-')).toBe(true);
    }
  });

  it('keeps text ids so interleaved segments stay separable', async () => {
    const start = (await canonicalFrames()).find(frame => frame.type === 'text-start');
    expect(start?.id).toBe('t1');
  });

  it('surfaces errors as real error frames and carries session metadata', async () => {
    const types = (await canonicalFrames()).map(frame => String(frame.type));
    expect(types).toContain('error');
    expect(types).not.toContain('data-error');
    // `start` carries sessionId in messageMetadata; cf-agent emitted no
    // framing at all. No `finish` here because the fixture ends in an error,
    // which terminates the stream — an errored stream does not finish.
    expect(types).toContain('start');
  });
});
