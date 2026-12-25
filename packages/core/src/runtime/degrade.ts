import { ToolValidationError } from '../tools/effect/schema.js';

export const SAFE_DEGRADED_MESSAGE =
  "I'm sorry — something went wrong on my side. Let me try to help you another way.";

export function isDegradableRuntimeError(error: unknown): boolean {
  return error instanceof ToolValidationError;
}
