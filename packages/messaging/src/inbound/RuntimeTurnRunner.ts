import { settledTurnEvents, type RuntimeLike, type TurnHandle } from '@kuralle-agents/core';
import { conversationKeyToString } from './ledger.js';
import type { TurnResult, TurnRunner } from './types.js';

export class RuntimeTurnRunner implements TurnRunner {
  constructor(private readonly runtime: Pick<RuntimeLike, 'run'>) {}

  runTurn(args: Parameters<TurnRunner['runTurn']>[0]): Promise<TurnResult> {
    return collect(this.runtime.run({
      sessionId: args.sessionId ?? conversationKeyToString(args.key),
      input: args.input,
      idempotencyKey: args.eventIds?.length
        ? JSON.stringify([conversationKeyToString(args.key), ...args.eventIds])
        : undefined,
      selection: args.selection,
      userId: args.userId,
      abortSignal: args.signal,
    }));
  }

  deliverSignal(args: Parameters<TurnRunner['deliverSignal']>[0]): Promise<TurnResult> {
    return collect(this.runtime.run({
      sessionId: args.sessionId ?? conversationKeyToString(args.key),
      signalDelivery: args.signal,
      abortSignal: args.signal2,
    }));
  }
}

async function collect(handle: TurnHandle): Promise<TurnResult> {
  const result: TurnResult = { parts: [], handoffToHuman: false };
  for await (const part of settledTurnEvents(handle)) {
    result.parts.push(part);
    if (part.type === 'paused') {
      result.suspended = {
        requestId: part.payload.interrupt.requestId,
        signalName: part.payload.waitingFor,
      };
    }
    if (part.type === 'handoff' && part.payload.targetAgent === 'human') result.handoffToHuman = true;
  }
  return result;
}
