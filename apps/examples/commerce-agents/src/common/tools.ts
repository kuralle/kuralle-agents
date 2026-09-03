// The tool frame both roles build on: a Kuralle `defineTool` whose input carries the optional
// `status` line, whose handler returns a ToolOutcome, and whose failure ladder never lets a
// tool exception end the turn. The outcome's text is what the model reads; its events reach
// the host as Kuralle `custom` stream parts.

import { defineTool, type AnyTool, type ToolContext } from '@kuralle-agents/core';
import { z } from 'zod';
import { sanitizeLabel, type Fence } from './fencing.js';
import type { HostEvent, ToolOutcome } from './outcome.js';
import { outcomeError } from './outcome.js';

export const STATUS_FIELD = 'status';
export const STATUS_MAX_CHARS = 60;
export const LOAD_SKILL = 'load_skill';

export interface ExecutorFrame {
  fence: Fence;
  /** Formatted with the tool name. */
  unavailableText: (name: string) => string;
  /** A role's own exception classes mapped to outcomes; null for the generic ladder. */
  domainError?: (error: unknown) => ToolOutcome | null;
}

export interface CommerceToolSpec<Shape extends z.ZodRawShape> {
  name: string;
  description: string;
  /** A presentation tool passes its payload schema as is; other tools get the `status` line added. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload schemas carry transforms
  input: z.ZodObject<Shape> | z.ZodType<any, any>;
  /** Presentation tools take no `status` line. */
  presentation?: boolean;
  parallelSafe?: boolean;
  needsApproval?: boolean;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
}

// No `max` on the schema: the runtime validates arguments before `execute`, and a label one
// character over would fail the whole call; the line is cut to STATUS_MAX_CHARS below instead.
export function statusProperty(reader: string) {
  return z
    .string()
    .describe(`A few plain words ${reader} sees while this runs, saying what you are doing for them; no tool or system names.`)
    .optional();
}

export function emitHostEvent(ctx: ToolContext | undefined, event: HostEvent): void {
  ctx?.emit({ channel: 'internal', type: 'custom', payload: { name: event.name, data: event.data } });
}

export function emitOutcome(ctx: ToolContext | undefined, tool: string, outcome: ToolOutcome): void {
  for (const event of outcome.events ?? []) emitHostEvent(ctx, event);
  ctx?.emit({
    channel: 'internal',
    type: 'custom',
    payload: { name: 'tool_outcome', data: { tool, status: outcome.status ?? 'ok', gate: outcome.gate } },
  });
}

function invalidArgumentsText(name: string, error: z.ZodError): string {
  const issues = error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  return `${name} arguments were invalid — ${issues}. Adjust and call it again.`;
}

/** Build one Kuralle tool over the frame. `execute` never throws: a domain error maps to its
 *  outcome, anything else is reported as the tool being unavailable. */
export function defineCommerceTool<Shape extends z.ZodRawShape>(
  frame: ExecutorFrame,
  spec: CommerceToolSpec<Shape>,
  statusReader: string,
): AnyTool {
  const input =
    spec.presentation || !(spec.input instanceof z.ZodObject) ? spec.input : spec.input.extend({ [STATUS_FIELD]: statusProperty(statusReader) });
  return defineTool({
    name: spec.name,
    description: spec.description,
    input,
    parallelSafe: spec.parallelSafe ?? false,
    needsApproval: spec.needsApproval,
    replay: false,
    execute: async (rawArgs: unknown, ctx?: ToolContext) => {
      const record = (rawArgs && typeof rawArgs === 'object' ? { ...(rawArgs as Record<string, unknown>) } : {}) as Record<string, unknown>;
      const statusLine = spec.presentation ? undefined : record[STATUS_FIELD];
      delete record[STATUS_FIELD];
      if (typeof statusLine === 'string') {
        const label = sanitizeLabel(frame.fence.sanitizeText(statusLine, null), STATUS_MAX_CHARS);
        if (label) emitHostEvent(ctx, { name: 'progress', data: { message: label, tool: spec.name } });
      }
      let outcome: ToolOutcome;
      const parsed = spec.input.safeParse(record);
      if (!parsed.success) {
        outcome = outcomeError(invalidArgumentsText(spec.name, parsed.error));
      } else {
        try {
          outcome = await spec.run(parsed.data as Record<string, unknown>, ctx as ToolContext);
        } catch (error) {
          const mapped = frame.domainError?.(error) ?? null;
          if (mapped) {
            outcome = mapped;
          } else {
            console.warn(`[commerce] tool ${spec.name} failed and is reported as unavailable:`, error);
            outcome = outcomeError(frame.unavailableText(spec.name));
          }
        }
      }
      emitOutcome(ctx, spec.name, outcome);
      return outcome.text;
    },
  });
}
