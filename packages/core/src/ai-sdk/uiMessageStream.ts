import {
  createUIMessageStream,
  type UIMessage,
  type UIMessageStreamWriter,
} from 'ai';
import type { ChoiceOption } from '../types/selection.js';
import type { StreamPart, StreamPartBase } from '../types/stream.js';

export type KuralleMetadata = { sessionId?: string };

export type KuralleDataParts = {
  'kuralle-handoff': { targetAgent: string; reason?: string };
  'kuralle-interactive': { nodeId: string; prompt: string; options: ChoiceOption[] };
  'kuralle-safety': {
    kind: 'safety-blocked' | 'pipeline-validation-block';
    moderator?: string;
    rationale: string;
    userFacingMessage?: string;
  };
  'kuralle-control': {
    event: 'interrupted' | 'paused';
    reason?: string;
    waitingFor?: string;
    interrupt?: import('../types/stream.js').HitlInterrupt;
  };
  'kuralle-custom': { name: string; data: unknown };
};

export type KuralleUIMessage = UIMessage<KuralleMetadata, KuralleDataParts>;

class ClientStreamError extends Error {}

function createIdSequence(): (prefix: string) => string {
  const counts = new Map<string, number>();
  return (prefix: string) => {
    const n = (counts.get(prefix) ?? 0) + 1;
    counts.set(prefix, n);
    return `${prefix}-${n}`;
  };
}

function writeHarnessPart(
  part: StreamPart,
  writer: UIMessageStreamWriter<KuralleUIMessage>,
  nextId: (prefix: string) => string,
): void {
  switch (part.type) {
    case 'text-start':
      writer.write({ type: 'text-start', id: part.payload.id });
      break;
    case 'text-delta':
      writer.write({ type: 'text-delta', id: part.payload.id, delta: part.payload.delta });
      break;
    case 'text-end':
    case 'text-cancel':
      writer.write({ type: 'text-end', id: part.payload.id });
      break;
    case 'tool-call':
      writer.write({
        type: 'tool-input-available',
        toolCallId: part.payload.toolCallId ?? nextId('tool'),
        toolName: part.payload.toolName,
        input: part.payload.args,
      });
      break;
    case 'tool-result':
      writer.write({
        type: 'tool-output-available',
        toolCallId: part.payload.toolCallId ?? 'unknown',
        output: part.payload.result,
      });
      break;
    case 'handoff':
      writer.write({
        type: 'data-kuralle-handoff',
        id: nextId('handoff'),
        data: { targetAgent: part.payload.targetAgent, reason: part.payload.reason },
      });
      break;
    case 'interactive':
      writer.write({
        type: 'data-kuralle-interactive',
        id: part.payload.nodeId,
        data: {
          nodeId: part.payload.nodeId,
          prompt: part.payload.prompt,
          options: part.payload.options,
        },
      });
      break;
    case 'safety-blocked':
      writer.write({
        type: 'data-kuralle-safety',
        id: nextId('safety'),
        data: {
          kind: 'safety-blocked',
          moderator: part.payload.moderator,
          rationale: part.payload.rationale,
          userFacingMessage: part.payload.userFacingMessage,
        },
      });
      break;
    case 'pipeline-validation-block':
      writer.write({
        type: 'data-kuralle-safety',
        id: nextId('safety'),
        data: {
          kind: 'pipeline-validation-block',
          rationale: part.payload.rationale,
          userFacingMessage: part.payload.userFacingMessage,
        },
      });
      break;
    case 'interrupted':
      writer.write({
        type: 'data-kuralle-control',
        data: { event: 'interrupted', reason: part.payload.reason },
        transient: true,
      });
      break;
    case 'paused':
      writer.write({
        type: 'data-kuralle-control',
        data: {
          event: 'paused',
          waitingFor: part.payload.waitingFor,
          interrupt: part.payload.interrupt,
        },
        transient: true,
      });
      break;
    case 'custom':
      writer.write({
        type: 'data-kuralle-custom',
        data: { name: part.payload.name, data: part.payload.data },
        transient: true,
      });
      break;
    case 'error':
      throw new ClientStreamError(part.payload.error);
    case 'done':
    case 'turn-end':
      break;
    default: {
      const _internalOnly: StreamPartBase<'internal'> = part;
      void _internalOnly;
    }
  }
}

export function harnessToUIMessageStream(
  source: AsyncIterable<StreamPart>,
  opts?: { sessionId?: string },
): ReadableStream {
  return createUIMessageStream<KuralleUIMessage>({
    onError: (error) =>
      error instanceof ClientStreamError ? error.message : 'An error occurred.',
    execute: async ({ writer }) => {
      const nextId = createIdSequence();
      let doneSessionId = opts?.sessionId;

      if (doneSessionId) {
        writer.write({
          type: 'start',
          messageMetadata: { sessionId: doneSessionId },
        });
      }

      for await (const part of source) {
        if (part.type === 'done' && part.payload.sessionId) {
          doneSessionId = doneSessionId ?? part.payload.sessionId;
        } else {
          writeHarnessPart(part, writer, nextId);
        }
      }

      if (doneSessionId) {
        writer.write({
          type: 'finish',
          messageMetadata: { sessionId: doneSessionId },
        });
      }
    },
  });
}
