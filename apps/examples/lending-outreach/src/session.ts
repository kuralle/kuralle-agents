import type { ToolContext } from '@kuralle-agents/core';
import type { Conversation } from './types.js';

export const FRONT_DESK = 'front_desk';

/**
 * Who answers is read from the database, never chosen by the model. Until identity is
 * confirmed that is the front desk, which has no account tools and no idea why we wrote.
 */
export function agentIdFor(conversation: Conversation): string {
  if (conversation.campaign === 'sales') return 'sales';
  return conversation.verified ? conversation.campaign : FRONT_DESK;
}

/** Confirming or withdrawing identity starts a new session, so neither side inherits the other's prompt. */
export function sessionIdFor(conversation: Conversation): string {
  return `${conversation.id}:${conversation.sessionNumber}`;
}

export function conversationIdFrom(ctx?: ToolContext): string {
  const sessionId = ctx?.session.id;
  if (!sessionId) throw new Error('Tool context is missing a session.');
  return conversationIdFromSession(sessionId);
}

export function conversationIdFromSession(sessionId: string): string {
  return sessionId.slice(0, sessionId.lastIndexOf(':'));
}
