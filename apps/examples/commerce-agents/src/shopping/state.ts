// Where the shopping session state lives: on the Kuralle session's working memory, so it is
// persisted with the session by whatever SessionStore the runtime uses and survives across
// turns and, with a durable store, across processes.

import type { Session } from '@kuralle-agents/core';
import { emptyShoppingState, type ShoppingSessionState } from './types.js';

export const SHOPPING_STATE_KEY = '__commerce_shopping';

export function shoppingState(session: Pick<Session, 'workingMemory'>): ShoppingSessionState {
  const existing = session.workingMemory[SHOPPING_STATE_KEY] as ShoppingSessionState | undefined;
  if (existing && typeof existing === 'object' && existing.seen_products) return existing;
  const fresh = emptyShoppingState();
  session.workingMemory[SHOPPING_STATE_KEY] = fresh;
  return fresh;
}
