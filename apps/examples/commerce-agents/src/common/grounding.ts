// Grounding rules: a rule reads the user's message and names one read tool the turn must
// start with. Kuralle cannot force a tool choice on the model, so the host prefetches the
// read (the reference's Agent SDK path) and injects the result ahead of the turn.

const MONEY_LITERAL = /\$\s?\d/;
const PERCENT_LITERAL = /\d+\s?%/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesAny(text: string, needles: readonly string[]): boolean {
  const lowered = text.toLowerCase();
  for (const needle of needles) {
    const cleaned = needle.toLowerCase().trim();
    if (!cleaned) continue;
    if (cleaned === '?') {
      if (lowered.includes('?')) return true;
    } else if (new RegExp(`\\b${escapeRegExp(cleaned)}\\b`).test(lowered)) {
      return true;
    }
  }
  return false;
}

export function matchesTermsAndCues(
  text: string,
  terms: readonly string[],
  cues: readonly string[],
  options: { numericLiterals?: boolean } = {},
): boolean {
  if (!text || terms.length === 0 || cues.length === 0 || !matchesAny(text, cues)) return false;
  if (matchesAny(text, terms)) return true;
  return Boolean(options.numericLiterals && (MONEY_LITERAL.test(text) || PERCENT_LITERAL.test(text)));
}

export function findToken(text: string, patterns: readonly string[]): string | null {
  let token: string | null = null;
  if (!text) return null;
  for (const pattern of patterns) {
    const match = new RegExp(pattern, 'i').exec(text);
    if (match && (token === null || match[0].length > token.length)) token = match[0];
  }
  return token;
}

export interface GroundingRule<Config, State> {
  name: string;
  tool: string;
  fires: (config: Config, text: string, state: State) => Record<string, unknown> | null;
  /** The line a prefetching host puts above the tool result; a rule without one is skipped. */
  prefetchIntro?: (args: Record<string, unknown>) => string;
}

export function firstFiringRule<Config, State>(
  rules: readonly GroundingRule<Config, State>[],
  config: Config,
  text: string,
  state: State,
): { rule: GroundingRule<Config, State>; args: Record<string, unknown> } | null {
  for (const rule of rules) {
    const args = rule.fires(config, text, state);
    if (args !== null) return { rule, args };
  }
  return null;
}
