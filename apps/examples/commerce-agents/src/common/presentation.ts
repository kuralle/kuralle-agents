// Presentation tools: the component spec the built-ins and deployment extensions share, and
// the one runner that validates a call, enriches it, and produces its `ui` event. The model
// selects and annotates; every fact on the component is joined server-side.

import { z } from 'zod';
import { sanitizeSuggestionChips } from './fencing.js';
import { outcomeError, outcomeHeld, outcomeOk, uiEvent, type ToolOutcome } from './outcome.js';

export const CHIPS_TOOL = 'present_suggestions';
export const CHIPS_COMPONENT = 'suggestions';

export class PresentationRefused extends Error {
  constructor(
    message: string,
    readonly gate?: string,
  ) {
    super(message);
  }
}

export const presentSuggestionsPayload = z
  .object({
    suggestions: z.array(z.string()).min(1).max(4),
  })
  .transform((value, ctx) => {
    const suggestions = sanitizeSuggestionChips(value.suggestions);
    if (suggestions.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'every suggestion was empty after sanitization — send 1-4 short, plain-text suggestions.',
      });
      return z.NEVER;
    }
    return { suggestions };
  });

export interface EnrichmentContext<Backend = unknown, Config = unknown, Session = unknown, State = unknown> {
  backend: Backend;
  config: Config;
  session: Session;
  state: State;
  /** A hook appends anything the model should hear about the call (ids it dropped, text it removed). */
  notes: string[];
}

export type EnrichFn<Payload, Backend, Config, Session, State> = (
  payload: Payload,
  context: EnrichmentContext<Backend, Config, Session, State>,
) => Promise<Record<string, unknown>>;

/** One presentation tool: the model-facing schema, the `component` the host renders, and the
 *  hook that joins server data onto the payload. Without `enrich` the payload renders as sent. */
export interface PresentationComponent<
  Payload = unknown,
  Backend = unknown,
  Config = unknown,
  Session = unknown,
  State = unknown,
> {
  name: string;
  component: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload schemas differ per component
  payload: z.ZodType<Payload, any>;
  enrich?: EnrichFn<Payload, Backend, Config, Session, State>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased for heterogeneous registries
export type AnyPresentationComponent<B = any, C = any, S = any, St = any> = PresentationComponent<any, B, C, S, St>;

export function invalidPayloadPrefix(toolName: string): string {
  return `Invalid ${toolName} payload:`;
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

export async function runPresentation<P, B, C, S, St>(
  spec: PresentationComponent<P, B, C, S, St>,
  toolInput: unknown,
  context: EnrichmentContext<B, C, S, St>,
  displayedText: string,
): Promise<ToolOutcome> {
  const parsed = spec.payload.safeParse(toolInput);
  if (!parsed.success) {
    return outcomeError(`${invalidPayloadPrefix(spec.name)} ${describeIssues(parsed.error)}`);
  }
  let enriched: Record<string, unknown>;
  if (!spec.enrich) {
    enriched = { ...(parsed.data as Record<string, unknown>) };
  } else {
    try {
      enriched = await spec.enrich(parsed.data, context);
    } catch (error) {
      if (error instanceof PresentationRefused) {
        return error.gate ? outcomeHeld(error.gate, error.message) : outcomeError(error.message);
      }
      if (error instanceof z.ZodError) return outcomeError(describeIssues(error));
      if (error instanceof Error && error.name === 'PresentationValueError') return outcomeError(error.message);
      throw error;
    }
  }
  const text = [displayedText, ...context.notes].join(' ');
  return outcomeOk(text, [uiEvent(spec.component, enriched)]);
}

/** An enrich hook raises this for a payload it cannot render; the message goes back to the model. */
export class PresentationValueError extends Error {
  override readonly name = 'PresentationValueError';
}
