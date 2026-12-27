import type { ModelMessage } from 'ai';

type CallerMessages = 'seedMessages' | 'historyDelta' | 'appendHistory';

/**
 * Caller supplied a message array containing `role: 'system'`.
 * Tagged by `name` (not `instanceof`) so transports map it to 400 cleanly.
 */
export class InvalidCallerMessagesError extends Error {
  readonly name = 'InvalidCallerMessagesError';
  readonly field: CallerMessages;
  readonly index: number;

  constructor(field: CallerMessages, index: number) {
    super(
      `${field} must not contain role: 'system' messages (index ${index}); ` +
        'use callerInstructions or system notes instead',
    );
    this.field = field;
    this.index = index;
  }
}

/** Caller-supplied message arrays must not seed system-role entries into the transcript. */
export function rejectSystemRoleInCallerMessages(
  messages: readonly ModelMessage[],
  context: CallerMessages,
): void {
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === 'system') {
      throw new InvalidCallerMessagesError(context, index);
    }
  }
}
