import type { WindowState } from '@kuralle-agents/messaging';
import type { SendDecision, SmartSendStrategist } from './strategist.js';

export function smartSend<TState extends Record<string, unknown> = Record<string, unknown>, TNext = SendDecision>(
  strategist: SmartSendStrategist,
  spec: {
    id: string;
    message: (s: TState) => string;
    intent?: string;
    window?: (s: TState) => WindowState;
    next?: (d: SendDecision, s: TState) => TNext;
  },
): (state: TState) => Promise<TNext | SendDecision> {
  return async (state: TState) => {
    const text = spec.message(state);
    const window: WindowState = spec.window?.(state) ?? {
      open: true,
      expiresAt: new Date(),
    };
    const decision = await strategist.decide({ text, window, intent: spec.intent });
    return spec.next ? spec.next(decision, state) : decision;
  };
}
