import type { ModelMessage } from 'ai';
import { toolErrorResult } from '../../tools/controlResults.js';
import { toolResultMessage } from '../channels/executeModelTool.js';
import { decisionKey, logicalRunId, nonReplayPrefix, stableEffectKey } from './idempotency.js';
import { findStepByKey } from './replay.js';
import type {
  DecidedToolCall,
  InterruptRequest,
  ModelDecision,
  RunState,
  StepRecord,
} from './types.js';

/** The decision at `ordinal` of the current turn, if the model already made it. */
export function findDecision(
  runState: RunState,
  steps: StepRecord[],
  ordinal: number,
): ModelDecision | undefined {
  const key = decisionKey(logicalRunId(runState.runId, runState.runEpoch), ordinal);
  return findStepByKey(steps, key)?.result as ModelDecision | undefined;
}

/**
 * Adds the tool work that only the journal knows to the transcript, for a turn that stopped. The
 * process may have died before it saved how many decisions it made, so the journal is counted.
 */
export function saveUnsettledWork(
  runState: RunState,
  steps: StepRecord[],
  maxToolResultTokens?: number,
): void {
  recoverContinuation(runState, steps);
  runState.messages = [
    ...runState.messages,
    ...unsettledMessages(runState, steps, maxToolResultTokens),
  ];
  settleJournal(runState, steps);
}

function settleJournal(runState: RunState, steps: StepRecord[]): void {
  let made = runState.modelDecisions?.settled ?? 0;
  while (findDecision(runState, steps, made)) made += 1;
  runState.modelDecisions = { made, settled: made };
}

/** Call in the same save that makes the transcript, or a new agent, account for every decision. */
export function settleDecisions(runState: RunState): void {
  const made = runState.modelDecisions?.made ?? 0;
  runState.modelDecisions = { made, settled: made };
}

/**
 * The transcript of what a turn did before it stopped without a reply. A new turn adds it, so the
 * model knows which of its tools already ran.
 */
export function unsettledMessages(
  runState: RunState,
  steps: StepRecord[],
  maxToolResultTokens?: number,
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let ordinal = runState.modelDecisions?.settled ?? 0; ; ordinal += 1) {
    const decision = findDecision(runState, steps, ordinal);
    if (!decision) return messages;
    messages.push(
      ...decision.messages,
      ...decision.calls.map((call) =>
        toolResultMessage(call, outcomeOf(call, steps), maxToolResultTokens),
      ),
    );
  }
}

/**
 * Saves what led up to the approval that the model's call waits for. Every other call of the same
 * answer gets a result, because a provider rejects a transcript with an unanswered call.
 * `messages` is the turn so far, or absent when the process died before it could save them.
 */
export function attachContinuation(
  runState: RunState,
  steps: StepRecord[],
  messages?: readonly ModelMessage[],
): void {
  const waitingFor = runState.waitingFor;
  if (waitingFor?.operation?.source !== 'model') return;
  const { toolCallId } = waitingFor.operation;
  const recorded = unsettledMessages(runState, steps);
  const led = messages ?? recorded.filter((message) => !resultIds(message).includes(toolCallId));
  const answered = new Set(led.flatMap(resultIds));
  const open = led.flatMap(calls).filter((call) => !answered.has(call.toolCallId));
  waitingFor.continuation = [
    ...led,
    ...open
      .filter((call) => call.toolCallId !== toolCallId)
      .map(
        (call) =>
          recorded.find((message) => resultIds(message).includes(call.toolCallId)) ??
          toolResultMessage(call, outcome(undefined, steps)),
      ),
  ];
  settleJournal(runState, steps);
}

/** Rebuilds what led up to an approval when the process died before it could save that. */
export function recoverContinuation(runState: RunState, steps: StepRecord[]): void {
  if (!runState.waitingFor?.continuation) attachContinuation(runState, steps);
}

/**
 * The transcript of a turn that waits for an approval, for a user who writes meanwhile. The approved
 * call reports its result later as a call of its own, since this one gets its answer now.
 */
export function reportWaitingTurn(
  runState: RunState,
  steps: StepRecord[],
  maxToolResultTokens?: number,
): ModelMessage[] {
  const waitingFor = runState.waitingFor;
  const operation = waitingFor?.operation;
  if (!waitingFor || !operation || waitingFor.transcriptCallId) return [];

  const messages: ModelMessage[] = [];
  for (let request: InterruptRequest | undefined = waitingFor; request; request = request.resumes) {
    if (!request.operation || !request.continuation?.length) continue;
    const { toolCallId, toolName, args, effectKey } = request.operation;
    const step = findStepByKey(steps, effectKey) ?? { status: 'paused' as const };
    messages.push(
      ...request.continuation,
      toolResultMessage({ toolCallId, toolName, input: args }, outcome(step, steps), maxToolResultTokens),
    );
  }

  const toolCallId = globalThis.crypto.randomUUID();
  const { toolName, args } = operation;
  waitingFor.continuation = [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName, input: args }] },
  ];
  waitingFor.transcriptCallId = toolCallId;
  delete waitingFor.resumes;
  return messages;
}

const calls = ({ role, content }: ModelMessage) =>
  role === 'assistant' && typeof content !== 'string'
    ? content.filter((part) => part.type === 'tool-call')
    : [];

const resultIds = ({ role, content }: ModelMessage): string[] =>
  role === 'tool'
    ? content.flatMap((part) => (part.type === 'tool-result' ? [part.toolCallId] : []))
    : [];

function outcomeOf({ effectKey }: DecidedToolCall, steps: StepRecord[]): unknown {
  const own = steps.filter(
    ({ key }) =>
      effectKey !== undefined && (key === effectKey || key.startsWith(nonReplayPrefix(effectKey))),
  );
  return outcome(own.at(-1), steps);
}

function outcome(step: Partial<StepRecord> | undefined, steps: StepRecord[]): unknown {
  if (step?.status === 'finished') return step.result;
  let reason =
    step?.error?.message ?? 'Not executed: the turn was interrupted before this call started.';
  if (step?.status === 'paused') {
    reason = 'Not finished: it waits for a decision.';
    const inside = finishedInside(step, steps);
    if (inside.length > 0) reason += ` These calls inside it finished: ${JSON.stringify(inside)}`;
  }
  return toolErrorResult(new Error(reason));
}

/** Tool calls that no model decision made, so a tool made them, since the paused one started. */
function finishedInside(paused: Partial<StepRecord>, steps: StepRecord[]) {
  if (paused.index === undefined) return [];
  const decided = new Set(
    steps.flatMap(({ kind, result }) =>
      kind === 'model' ? (result as ModelDecision).calls.map((call) => call.effectKey) : [],
    ),
  );
  return steps
    .filter(
      ({ kind, status, index, epoch, key }) =>
        kind === 'tool' &&
        status === 'finished' &&
        index > paused.index! &&
        epoch === paused.epoch &&
        !decided.has(stableEffectKey(key)),
    )
    .map(({ name, result }) => ({ toolName: name, result }));
}
