import { generateStructured } from '../../runtime/channels/generateStructured.js';
import {
  PROCEDURES_STATE_KEY,
  type ProcedureRuntimeState,
} from '../../harness/procedure.js';
import { z } from 'zod';
import type { LanguageModel } from 'ai';
import type {
  ValidationCapability,
  ValidateDecision,
  ValidateInput,
} from '../ValidationCapability.js';

export interface GroundingValidatorOptions {
  /** Judge model, run at temperature 0. Use the agent's controlModel-class model. */
  model: LanguageModel;
  /** Extra domain rules appended to the judge prompt (e.g. "never promise refunds"). */
  instructions?: string;
  /**
   * When true, judge failures block the reply instead of failing open.
   * Default: `false` (fails open with confidence 0.5).
   */
  failClosed?: boolean;
  name?: string;
}

const verdictSchema = z.object({
  verdict: z.enum(['grounded', 'ungrounded']),
  /** Required when ungrounded: the same reply with unsupported claims removed/softened. */
  rewrittenOutput: z.union([z.string(), z.null()]),
  rationale: z.union([z.string(), z.null()]),
  confidence: z.number(),
});

export function isBlockedOrFailedToolResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const record = result as Record<string, unknown>;
  return record.blocked === true || record.executed === false || record.ok === false;
}

function summarizeProcedures(state: Record<string, unknown>): string[] {
  const raw = state[PROCEDURES_STATE_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const entries = Object.values(raw as Record<string, ProcedureRuntimeState>);
  if (entries.length === 0) return [];
  const lines = ['Procedures (authoritative execution status):'];
  for (const rt of entries) {
    const executed = rt.executedActions?.length ? rt.executedActions.join(', ') : 'none';
    const status = rt.completed
      ? 'COMPLETED'
      : 'IN PROGRESS — NOT COMPLETED / ACTION NOT EXECUTED';
    lines.push(
      `- ${rt.id}: ${status} (executedActions: ${executed}; values: ${truncateJson(rt.values, 200)})`,
    );
  }
  return lines;
}

function summarizeEvidence(input: ValidateInput): string {
  const lines: string[] = [];
  if (input.toolCallsMade.length === 0) {
    lines.push('Tool calls this turn: NONE — no external action was performed.');
  } else {
    lines.push('Tool calls this turn:');
    for (const call of input.toolCallsMade) {
      const result = truncateJson(call.result, 400);
      const outcome = !call.success
        ? `FAILED: ${result}`
        : isBlockedOrFailedToolResult(call.result)
          ? `BLOCKED / NOT EXECUTED: ${result}`
          : result;
      lines.push(`- ${call.toolName}(${truncateJson(call.args, 200)}) → ${outcome}`);
    }
  }
  lines.push(...summarizeProcedures(input.state));
  const publicStateEntries = Object.entries(input.state).filter(([key]) => !key.startsWith('__'));
  if (publicStateEntries.length > 0) {
    lines.push('State (evidence written by earlier steps):');
    for (const [key, value] of publicStateEntries) {
      lines.push(`- ${key}: ${truncateJson(value, 200)}`);
    }
  }
  if (input.knowledgeCitations.length > 0) {
    lines.push(
      `Knowledge citations: ${input.knowledgeCitations.map((c) => c.title ?? c.id).join('; ')}`,
    );
  }
  return lines.join('\n');
}

function truncateJson(value: unknown, max: number): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * State-grounded output validator: checks the assistant reply for action/fact
 * claims unsupported by this turn's tool calls, procedure state, or citations —
 * the "order placed" or "promise recorded" with no executed action class of
 * hallucination.
 *
 * Repair policy is rewrite-not-block: an ungrounded claim is rewritten out of
 * the reply rather than replacing the whole turn with an apology, so the
 * conversation keeps moving. If the judge flags ungrounded but cannot produce
 * a rewrite, the turn is blocked (fail safe). Set `failClosed: true` in
 * regulated domains to block rather than pass through on judge errors.
 */
export function createGroundingValidator(options: GroundingValidatorOptions): ValidationCapability {
  return {
    name: options.name ?? 'grounding-validator',
    async validate(input: ValidateInput): Promise<ValidateDecision> {
      let verdict: z.infer<typeof verdictSchema>;
      try {
        const { object } = await generateStructured({
          model: options.model,
          schema: verdictSchema,
          temperature: 0,
          abortSignal: input.abortSignal,
          telemetry: input.telemetry,
          system: [
            'You are a grounding judge for a customer-facing agent. Decide whether the assistant reply',
            'claims any COMPLETED action or specific fact that the evidence below does not support.',
            'Examples of ungrounded claims: "your order has been placed" or "your promise is recorded"',
            'with no executed action; inventing prices, dates, IDs, or policies not present in tool',
            'results, state, or citations.',
            'If a procedure is listed as IN PROGRESS — NOT COMPLETED (or a tool call was BLOCKED / NOT EXECUTED)',
            'and no matching action tool succeeded this turn, ANY reply claiming that action was recorded,',
            'booked, submitted, scheduled, or completed is UNGROUNDED.',
            'Asking questions, reading details back for confirmation, describing next steps, or hedged language is grounded.',
            'If ungrounded, produce rewrittenOutput in the exact same language and script as the assistant reply:',
            'the SAME reply with unsupported claims removed or softened into honest next steps.',
            options.instructions ? `Additional rules:\n${options.instructions}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          prompt: [
            `User message:\n${input.userMessage}`,
            `Assistant reply:\n${input.assistantOutput}`,
            `Evidence:\n${summarizeEvidence(input)}`,
          ].join('\n\n'),
        });
        verdict = object;
      } catch {
        if (options.failClosed) {
          return { decision: 'block', confidence: 0, rationale: 'grounding judge unavailable' };
        }
        return { decision: 'continue', confidence: 0.5, rationale: 'grounding judge unavailable' };
      }

      if (verdict.verdict === 'grounded') {
        return { decision: 'continue', confidence: verdict.confidence };
      }
      if (verdict.rewrittenOutput && verdict.rewrittenOutput.trim()) {
        return {
          decision: 'rewrite',
          confidence: verdict.confidence,
          rewrittenOutput: verdict.rewrittenOutput,
          rationale: verdict.rationale ?? 'ungrounded claim removed',
        };
      }
      return {
        decision: 'block',
        confidence: verdict.confidence,
        rationale: verdict.rationale ?? 'ungrounded claim with no safe rewrite',
      };
    },
  };
}
