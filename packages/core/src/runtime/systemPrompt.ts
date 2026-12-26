import type { SystemModelMessage } from 'ai';
import type { Instructions } from '../types/agentConfig.js';
import type { TurnControl } from '../types/channel.js';
import { isHandoffResult } from '../tools/handoff.js';
import { isFinalResult } from '../tools/final.js';
import { isEscalateResult, isRecoverResult } from '../tools/controlResults.js';

export async function renderInstructions(
  value: Instructions,
  state: Record<string, unknown>,
): Promise<string> {
  if (typeof value === 'string') return value;
  return await value({ state });
}

export function resolveInstructions(
  instructions: Instructions,
  state: Record<string, unknown>,
): string {
  if (typeof instructions === 'string') {
    return instructions;
  }
  const result = instructions({ state });
  if (typeof result === 'string') {
    return result;
  }
  throw new Error('Instructions function must return a string synchronously when resolved synchronously');
}

/**
 * Lives in the stable head so it sits inside the cache breakpoint rather than being
 * re-billed every turn.
 */
export const PARALLEL_TOOL_INSTRUCTION =
  'Tool use: if you need several independent tools, call them all in one response — they ' +
  'run in parallel and cost a single round-trip. Only batch calls that do not depend on ' +
  "each other's results; anything that needs a previous result must wait for it. " +
  'Always respond naturally in the exact language and script the user used.';

/**
 * Compose the agent base layer into a stable system-message array.
 *
 * TWO messages, deliberately. The cache breakpoint sits on `messages[0]` (head):
 *   head     = base instructions + parallel tool note + skills + procedure catalog (byte-stable!)
 *   volatile = working memory + active procedure state / turn prompt (changes turn to turn)
 */
export function composeSystem(
  base: Instructions | undefined,
  volatilePrompt: string,
  state: Record<string, unknown>,
  skillPrompt?: string,
  workingMemoryPrompt?: string,
  procedureCatalog?: string,
): SystemModelMessage[] {
  const baseText = base ? resolveInstructions(base, state) : '';
  const authored = [baseText, skillPrompt, procedureCatalog].filter((s) => s && s.trim());
  const head =
    authored.length > 0
      ? [authored[0], PARALLEL_TOOL_INSTRUCTION, ...authored.slice(1)].join('\n\n')
      : '';
  const volatile = [workingMemoryPrompt, volatilePrompt].filter((s) => s && s.trim()).join('\n\n');

  const messages: SystemModelMessage[] = [];
  if (head.trim()) messages.push({ role: 'system', content: head });
  if (volatile.trim()) messages.push({ role: 'system', content: volatile });
  return messages;
}

export function classifyControl(result: unknown): TurnControl | undefined {
  if (isHandoffResult(result)) {
    return {
      type: 'handoff',
      target: result.targetAgentId ?? result.targetAgent,
      reason: result.reason,
      ...(result.userMessage ? { userMessage: result.userMessage } : {}),
    };
  }
  if (isFinalResult(result)) {
    return { type: 'end', reason: result.text };
  }
  if (isEscalateResult(result)) {
    return { type: 'escalate', reason: result.reason };
  }
  if (isRecoverResult(result)) {
    return { type: 'recover', reason: result.reason };
  }
  return undefined;
}
