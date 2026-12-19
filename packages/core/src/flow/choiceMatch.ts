import { latestUserMessageText } from '../runtime/userInput.js';
import { z } from 'zod';
import type { DecideNode } from '../types/flow.js';
import type { ChoiceOption } from '../types/selection.js';
import type { JSONValue, SystemModelMessage } from 'ai';
import type { RunContext } from '../types/run-context.js';
import { instrumentedGenerateStructured } from '../runtime/channels/instrumentModelCall.js';

/** Reserved enum member: the model declines to pick a listed choice. Never reaches `decide`. */
export const CHOICE_NONE = '__none';

function normalize(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

function keywordTerms(text: string): string[] {
  return normalize(text)
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 4);
}

export function isConstrainedChoiceEnumSchema(schema: unknown): boolean {
  if (!(schema instanceof z.ZodObject)) {
    return false;
  }
  return schema.shape.choice instanceof z.ZodEnum;
}

export function isChoiceFieldSchema(schema: unknown): schema is z.ZodObject<{ choice: z.ZodString }> {
  if (!(schema instanceof z.ZodObject)) {
    return false;
  }
  const keys = Object.keys(schema.shape);
  if (keys.length !== 1 || keys[0] !== 'choice') {
    return false;
  }
  return schema.shape.choice instanceof z.ZodString;
}

export function buildChoiceEnumSchema(choices: ChoiceOption[]): z.ZodObject<{ choice: z.ZodEnum<Record<string, string>> }> {
  const ids = choices.map((c) => c.id);
  if (ids.length === 0) {
    return z.object({ choice: z.enum([CHOICE_NONE]) });
  }
  const members = [ids[0]!, ...ids.slice(1), CHOICE_NONE];
  return z.object({ choice: z.enum(members) });
}

export function matchChoiceFromInput(input: string, choices: ChoiceOption[]): string | undefined {
  const normalized = normalize(input);
  if (!normalized) {
    return undefined;
  }

  const idMatches = choices.filter((c) => normalize(c.id) === normalized).map((c) => c.id);
  if (idMatches.length === 1) {
    return idMatches[0];
  }
  if (idMatches.length > 1) {
    return undefined;
  }

  const labelMatches = choices.filter((c) => normalize(c.label) === normalized).map((c) => c.id);
  if (labelMatches.length === 1) {
    return labelMatches[0];
  }
  if (labelMatches.length > 1) {
    return undefined;
  }

  const keywordMatches: string[] = [];
  for (const choice of choices) {
    const terms = keywordTerms(choice.label);
    if (terms.length > 0 && terms.some((term) => normalized.includes(term))) {
      keywordMatches.push(choice.id);
    }
  }
  if (keywordMatches.length === 1) {
    return keywordMatches[0];
  }
  return undefined;
}

function usesConstrainedChoices(node: DecideNode): boolean {
  return (node.choices?.length ?? 0) > 0 && isChoiceFieldSchema(node.schema);
}

/** Whether the user's input picked none of the node's choices, so there is nothing to decide yet. */
export function isUnmatchedChoice(node: DecideNode, decision: unknown): boolean {
  return (
    usesConstrainedChoices(node) &&
    (decision as { choice?: unknown } | null)?.choice === CHOICE_NONE
  );
}

export async function resolveStructuredDecide(
  node: DecideNode,
  ctx: RunContext,
  system: string | SystemModelMessage[],
  providerOptions?: Record<string, Record<string, JSONValue>>,
): Promise<unknown> {
  const prepared = prepareStructuredDecide(node, ctx);
  if (prepared.kind === 'immediate') return prepared.value;
  const schema = prepared.schema;

  return instrumentedGenerateStructured(ctx, {
    model: ctx.controlModel,
    schema,
    system: systemText(system),
    messages: ctx.runState.messages,
    temperature: 0,
    abortSignal: ctx.abortSignal,
    controlPath: true,
    ...(providerOptions ? { providerOptions } : {}),
  });
}

export type PreparedStructuredDecision =
  | { kind: 'immediate'; value: unknown }
  | { kind: 'model'; schema: z.ZodType };

/** Resolve deterministic choice matches and the exact schema used by model-backed decide nodes. */
export function prepareStructuredDecide(
  node: DecideNode,
  ctx: Pick<RunContext, 'runState'>,
): PreparedStructuredDecision {
  const schema = node.schema as z.ZodType;

  if (!usesConstrainedChoices(node)) {
    return { kind: 'model', schema };
  }

  const input = latestUserMessageText(ctx.runState.messages);
  if (input) {
    const matched = matchChoiceFromInput(input, node.choices!);
    if (matched) {
      return { kind: 'immediate', value: { choice: matched } };
    }
  }

  return { kind: 'model', schema: buildChoiceEnumSchema(node.choices!) };
}

/**
 * A structured call takes a string system prompt. Decide nodes still get the cache benefits
 * that matter on this path — promptCacheKey and gateway auto-caching ride providerOptions,
 * which is provider-level and independent of message structure.
 */
function systemText(system: string | SystemModelMessage[]): string {
  return typeof system === 'string'
    ? system
    : system.map((m) => String(m.content ?? '')).join('\n\n');
}
