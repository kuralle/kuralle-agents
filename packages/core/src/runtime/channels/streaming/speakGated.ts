import type { TurnControl } from '../../../types/channel.js';
import { isControlFlowSignal } from '../../controlFlowSignal.js';
import type { RunContext } from '../../../types/run-context.js';
import { emitTextMessage } from '../textBlocks.js';
import { SentenceAggregator } from './SentenceAggregator.js';
import type { StreamMode } from './mode.js';

export interface TokenSource {
  [Symbol.asyncIterator](): AsyncIterator<{ delta: string }>;
}

export interface GateOutcome {
  blocked: boolean;
  text: string;
  reason?: string;
  control?: TurnControl;
  confidence?: number;
}

async function emitBlockedSafeMessage(
  ctx: RunContext,
  turnId: string,
  started: boolean,
  outcome: GateOutcome,
): Promise<{ text: string; control?: TurnControl; confidence?: number }> {
  if (started) {
    ctx.emit({
      channel: 'client',
      type: 'text-cancel',
      payload: { id: turnId, reason: outcome.reason ?? 'blocked' },
    });
  }
  emitTextMessage(ctx.emit, outcome.text);
  return {
    text: outcome.text,
    control: outcome.control,
    confidence: outcome.confidence,
  };
}

export async function speakGated(args: {
  ctx: RunContext;
  mode: StreamMode;
  turnId: string;
  source: TokenSource;
  runGate: (fullOrSentence: string, final: boolean) => Promise<GateOutcome>;
}): Promise<{ text: string; control?: TurnControl; confidence?: number }> {
  const { ctx, mode, turnId, source, runGate } = args;

  if (mode === 'turn') {
    let full = '';
    try {
      for await (const { delta } of source) {
        full += delta;
      }
    } catch (err) {
      // A suspend unwinds through here on its way to the host loop. It is not a failure and
      // must not reach the user as one — the same rule executeModelToolCall and runFlow
      // already apply. This third path was missed, so an approval pause still surfaced as
      // "error: Run suspended waiting for __approval" mid-conversation.
      if (isControlFlowSignal(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      ctx.emit({ channel: 'client', type: 'error', payload: { error: message } });
      throw err instanceof Error ? err : new Error(message);
    }
    const decision = await runGate(full, true);
    emitTextMessage(ctx.emit, decision.text, { id: turnId });
    return {
      text: decision.text,
      control: decision.control,
      confidence: decision.confidence,
    };
  }

  const agg = new SentenceAggregator();
  let started = false;
  let emitted = '';
  let leadingSpace = '';

  /** The message opens with its first visible text, so a step that only calls a tool sends none. */
  const emitCleared = (chunk: string) => {
    let delta = chunk;
    if (!started) {
      leadingSpace += chunk;
      if (!leadingSpace.trim()) return;
      delta = leadingSpace;
      ctx.emit({ channel: 'client', type: 'text-start', payload: { id: turnId } });
      started = true;
    }
    if (!delta) return;
    ctx.emit({ channel: 'client', type: 'text-delta', payload: { id: turnId, delta } });
    emitted += delta;
  };

  const gateSentence = async (
    sentence: string,
    final: boolean,
  ): Promise<{ text: string; control?: TurnControl; confidence?: number } | null> => {
    const decision = await runGate(sentence.trim(), final);
    if (decision.blocked) {
      return emitBlockedSafeMessage(ctx, turnId, started, decision);
    }
    emitCleared(sentence);
    return null;
  };

  try {
    for await (const { delta } of source) {
      if (mode === 'token') {
        emitCleared(delta);
        continue;
      }

      for (const sentence of agg.push(delta)) {
        const blocked = await gateSentence(sentence, false);
        if (blocked) return blocked;
      }
    }

    if (mode === 'sentence') {
      const tail = agg.flush();
      if (tail) {
        const blocked = await gateSentence(tail, true);
        if (blocked) return blocked;
      }
    }

    if (started) {
      ctx.emit({ channel: 'client', type: 'text-end', payload: { id: turnId } });
    }
    return { text: emitted };
  } catch (err) {
    if (isControlFlowSignal(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    ctx.emit({ channel: 'client', type: 'error', payload: { error: message } });
    if (started) {
      ctx.emit({
        channel: 'client',
        type: 'text-cancel',
        payload: { id: turnId, reason: message },
      });
    }
    throw err instanceof Error ? err : new Error(message);
  }
}
