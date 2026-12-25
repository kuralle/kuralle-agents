import type { ChoiceOption } from '@kuralle-agents/core';

export function withChoices<N extends Record<string, unknown>>(
  target: N,
  options: ChoiceOption[],
): N & { choices: ChoiceOption[] } {
  return { ...target, choices: options };
}
