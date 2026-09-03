import type { Session } from '@kuralle-agents/core';
import { emptyMerchantState, type MerchantSessionState } from './types.js';

export const MERCHANT_STATE_KEY = '__commerce_merchant';

export function merchantState(session: Pick<Session, 'workingMemory'>): MerchantSessionState {
  const existing = session.workingMemory[MERCHANT_STATE_KEY] as MerchantSessionState | undefined;
  if (existing && typeof existing === 'object' && existing.seen_listings) return existing;
  const fresh = emptyMerchantState();
  session.workingMemory[MERCHANT_STATE_KEY] = fresh;
  return fresh;
}
