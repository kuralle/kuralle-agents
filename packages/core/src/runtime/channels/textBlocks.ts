import type { StreamPart, TextStartPayload } from '../../types/stream.js';

/** Sends one whole message. Without text there is no message, so clients get no empty bubble. */
export function emitTextMessage(
  emit: (part: StreamPart) => void,
  text: string,
  { id = globalThis.crypto.randomUUID(), ...about }: Partial<TextStartPayload> = {},
): void {
  if (!text.trim()) return;
  emit({ channel: 'client', type: 'text-start', payload: { id, ...about } });
  emit({ channel: 'client', type: 'text-delta', payload: { id, delta: text } });
  emit({ channel: 'client', type: 'text-end', payload: { id } });
}

export interface TextBlockJoiner {
  /** The next text belongs to a new block: another model step, or another text part in one step. */
  startBlock(): void;
  push(delta: string): void;
}

/**
 * Separates text blocks that share one output stream with a blank line, unless either side already
 * has whitespace at the join. Deltas inside a block pass through unchanged.
 */
export function createTextBlockJoiner(emit: (delta: string) => void): TextBlockJoiner {
  let previous = '';
  let atBlockStart = false;
  return {
    startBlock() {
      atBlockStart = true;
    },
    push(delta) {
      if (!delta) return;
      if (atBlockStart && previous && !/\s$/.test(previous) && !/^\s/.test(delta)) emit('\n\n');
      atBlockStart = false;
      previous = delta;
      emit(delta);
    },
  };
}
