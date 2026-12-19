import type { ModelMessage } from 'ai';
import type { AgentConfig } from '../types/agentConfig.js';
import type { ChannelDriver, TurnResult } from '../types/channel.js';
import type { CollectNode } from '../types/flow.js';
import type { RunContext } from '../types/run-context.js';
import type { RunState } from '../runtime/durable/types.js';
import { answerCollectQuestion, looksLikeOffScriptQuestion, runCollectDigression } from './collectDigression.js';
import { persistTurnUsageFromTurn } from '../runtime/turnTokenUsage.js';
import { hasPendingUserInput } from '../runtime/channels/inputBuffer.js';
import { mayCheckDigression } from '../types/input.js';
import { hasQuestionMark, latestUserMessageText, type UserInputContent } from '../runtime/userInput.js';
import { resolveCollectExtractionNode } from './nodeBuilders.js';
import {
  computeMissingFields,
  createExtractionSubmitTool,
  getCollectData,
  incrementCollectTurns,
  emitExtractionTelemetry,
  inferRequiredFields,
  mergeTurnExtraction,
  mergeExtractionData,
  projectCollectData,
  schemaSatisfied,
  takePendingRecoveryMessage,
  invalidCollectFields,
  setCollectData,
  submissionSettled,
} from './extraction.js';
import { resolveDeterministicSlots } from './slotResolution.js';
import { normalizeTransition } from './normalizeTransition.js';
import type { NormalizedTransition } from './normalizeTransition.js';
import { currentFlowState } from './flowState.js';

function appendAssistantMessage(run: RunState, text: string): void {
  if (!text.trim()) {
    return;
  }
  const message: ModelMessage = { role: 'assistant', content: text };
  run.messages = [...run.messages, message];
}

function appendUserMessage(run: RunState, input: UserInputContent): void {
  const message: ModelMessage = { role: 'user', content: input };
  run.messages = [...run.messages, message];
}

export async function collectUntilComplete(
  node: CollectNode,
  run: RunState,
  driver: ChannelDriver,
  ctx: RunContext,
  options?: { agent?: AgentConfig; activeFlowName?: string },
): Promise<NormalizedTransition> {
  const state = currentFlowState(run);
  // A satisfied collect defers completion for ONE pass when there is pending input,
  // so a correction ("no, Tuesday") is re-extracted and overwrites before completing
  // (G14). Bounded to a single pass so the loop cannot spin if a driver's awaitUser
  // does not clear the pending buffer — completion no longer depends on that.
  let pendingConsumed = false;
  for (;;) {
    if (
      (await schemaSatisfied(node, state)) &&
      (!hasPendingUserInput(ctx.session, ctx.runState) || pendingConsumed)
    ) {
      const data = await projectCollectData(node, state);
      return normalizeTransition(await node.onComplete(data, state));
    }

    // Acquire THIS turn's fresh input before extracting. If input is pending,
    // consume it so extraction reads the user's actual reply. If nothing is
    // pending AND the turn's input was already consumed by a prior node, pause:
    // the prompt was presented on node-enter, so await the next turn rather than
    // running extraction over stale history (which makes the model fabricate
    // required fields). On the run's first input-node the turn's input is in
    // `messages` with nothing pending and `turnInputConsumed` false, so we fall
    // through and extract it.
    let consumedPendingInput = false;
    if (hasPendingUserInput(ctx.session, ctx.runState)) {
      const signal = await driver.awaitUser(ctx);
      appendUserMessage(run, signal.input);
      pendingConsumed = true;
      consumedPendingInput = true;
    } else if (ctx.turnInputConsumed) {
      // No fresh input to extract this turn: ask (deterministically) for the
      // fields still missing and wait. Never run extraction over stale context.
      emitCollectAsk(node, run, ctx);
      return { kind: 'stay' };
    }
    ctx.turnInputConsumed = true;

    const turns = incrementCollectTurns(state, node.id);
    const maxTurns = node.maxTurns ?? 10;
    if (turns > maxTurns) {
      // Running out of turns is not the same as finishing. Calling onComplete here with
      // required fields still missing hands the rest of the flow a half-filled record and
      // lets an action node act on it — for an intake SOP that means creating a record
      // against whatever happened to be in state. Complete only if the node is genuinely
      // satisfied; otherwise this is a failure to collect, and a human should see it.
      if (await schemaSatisfied(node, state)) {
        const data = await projectCollectData(node, state);
        return normalizeTransition(await node.onComplete(data, state));
      }
      const missing = computeMissingFields(node, getCollectData(state, node.id));
      return normalizeTransition({
        escalate:
          `Could not collect ${missing.join(', ')} for "${node.id}" after ${maxTurns} turns.`,
      });
    }

    // Drop any collected value the schema rejects before working out what to ask for.
    // Without this a value that is present-but-invalid is neither missing (so it is never
    // re-asked) nor satisfying (so the node never completes) — the loop would spin to
    // maxTurns. Purging turns an invalid value back into a missing one, which the existing
    // ask/extract machinery already knows how to chase.
    const collected = getCollectData(state, node.id);
    const invalid = await invalidCollectFields(node, collected);
    if (invalid.length > 0) {
      for (const field of invalid) delete collected[field];
      setCollectData(state, node.id, collected);
    }

    const missingAtTurnStart = computeMissingFields(node, getCollectData(state, node.id));
    const userText = latestUserMessageText(run.messages) ?? '';
    const canDigress = options?.activeFlowName && ctx.outOfBandControl &&
      mayCheckDigression(ctx.turnInput, options.activeFlowName, false);
    const tier0 = resolveDeterministicSlots(node, {
      userText,
      state,
      missing: missingAtTurnStart,
    });
    if (Object.keys(tier0.resolved).length > 0) {
      const next = mergeExtractionData(getCollectData(state, node.id), tier0.resolved);
      setCollectData(state, node.id, next);
      emitExtractionTelemetry(node, state, tier0.resolved, ctx.emit, {
        slotSources: tier0.slotSources,
      });
    }

    const missingAfterTier0 = computeMissingFields(node, getCollectData(state, node.id));
    const ambiguous = new Set(tier0.ambiguous);
    const modelEligible = missingAfterTier0.filter((field) => !ambiguous.has(field));
    // A satisfied collect still extracts once when this turn consumed pending input,
    // so a correction can overwrite slots (G14). Skip the model only when this turn
    // had nothing left for it: tier 0 filled the remainder, or the leftovers are
    // ambiguous resolver hits.
    const correctionPass = consumedPendingInput && missingAtTurnStart.length === 0;
    const extractionFields = correctionPass
      ? (node.required ?? inferRequiredFields(node.schema)).filter((field) => !ambiguous.has(field))
      : modelEligible;

    if (extractionFields.length) {
      // An aside can also supply a field. Only commit evidence from this turn
      // unless the author explicitly distinguished literal and normalized slots.
      const extraction = canDigress && !node.verbatimFields && looksLikeOffScriptQuestion(userText)
        ? { ...node, verbatimFields: extractionFields }
        : node;
      const submitTool = createExtractionSubmitTool(node, extractionFields, { userMessage: userText });
      const resolved = await resolveCollectExtractionNode(node, extractionFields, state, submitTool);
      resolved.extractionSatisfied = (toolResults) =>
        submissionSettled(extraction, state, toolResults, userText);
      // Non-speaking extraction: the model's prose is DISCARDED (never emitted or
      // appended), so a collect turn cannot author narration that contradicts flow
      // state. Falls back to runAgentTurn for drivers without runExtraction; its
      // text is likewise dropped here. The user-facing question is the deterministic
      // `ask` emitted above — never model-authored.
      const turn = await (driver.runExtraction
        ? driver.runExtraction(resolved, ctx)
        : driver.runAgentTurn(resolved, ctx));
      await persistTurnUsageFromTurn(ctx, turn);
      mergeExtractionFromTurn(extraction, run, turn, ctx, userText);
    }

    const missingAfter = computeMissingFields(node, getCollectData(state, node.id));
    const advanced =
      missingAfter.length < missingAtTurnStart.length || await schemaSatisfied(node, state);

    // Answer the additional question without rerouting the message that
    // supplied a field. The next iteration completes or asks only for gaps.
    if (advanced && ctx.outOfBandControl && hasQuestionMark(userText)) {
      const aside = await answerCollectQuestion(node, run, driver, ctx);
      if (aside.kind === 'transition') return aside.transition;
      continue;
    }
    if (!extractionFields.length) {
      if (await schemaSatisfied(node, state)) continue;
      emitCollectAsk(node, run, ctx);
      return { kind: 'stay' };
    }

    // A digression is an aside FROM a flow, so it can never be the message that entered
    // it: routing that one asks the router who serves it with the active flow excluded,
    // leaving another agent (or an escalation) as the only possible answer, and the flow
    // dies on the turn it opened. Eligibility is read from the input's recorded
    // provenance — see `mayCheckDigression` for why a boolean cannot carry it.
    if (
      options?.agent &&
      options.activeFlowName &&
      canDigress && !advanced
    ) {
      const digression = await runCollectDigression({
        agent: options.agent,
        node,
        activeFlowName: options.activeFlowName,
        run,
        driver,
        ctx,
      });
      if (digression.kind === 'transition') {
        return digression.transition;
      }
      if (digression.kind === 'answeredThenResume') {
        emitCollectAsk(node, run, ctx);
        return { kind: 'stay' };
      }
    }
  }
}

function humanizeField(field: string): string {
  return field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Deterministic, framework-authored question for the still-missing fields. Uses
 *  the node's `ask` when provided, else a safe default that never references a
 *  downstream outcome (order/delivery/payment/website). */
function renderCollectAsk(node: CollectNode, missing: string[], state: RunState['state']): string {
  if (node.ask) {
    return node.ask(missing, state);
  }
  if (missing.length === 1) {
    return `Could you share your ${humanizeField(missing[0]!)}?`;
  }
  if (missing.length > 1) {
    return `Could you share: ${missing.map(humanizeField).join(', ')}?`;
  }
  return 'Could you tell me a little more?';
}

export function emitCollectAsk(node: CollectNode, run: RunState, ctx: RunContext): void {
  const state = currentFlowState(run);
  const missing = computeMissingFields(node, getCollectData(state, node.id));
  const ask = renderCollectAsk(node, missing, state);
  // A recovery reason is author-written and shown ONCE, ahead of the ask. Both halves
  // are deterministic copy: the user learns what blocked them without the model getting
  // an opportunity to rephrase a business rule.
  const reason = takePendingRecoveryMessage(state, node.id);
  const text = reason ? `${reason}\n\n${ask}`.trim() : ask;
  if (!text.trim()) {
    return;
  }
  const id = crypto.randomUUID();
  ctx.emit({ channel: 'client', type: 'text-start', payload: { id } });
  ctx.emit({ channel: 'client', type: 'text-delta', payload: { id, delta: text } });
  ctx.emit({ channel: 'client', type: 'text-end', payload: { id } });
  ctx.emit({ channel: 'internal', type: 'turn-end', payload: {} });
  appendAssistantMessage(run, text);
}

function mergeExtractionFromTurn(
  node: CollectNode,
  run: RunState,
  turn: TurnResult,
  ctx: RunContext,
  sourceText: string,
): void {
  const { submitted, dropped, slotSources } = mergeTurnExtraction(
    node,
    currentFlowState(run),
    turn.toolResults.map((record) => ({ name: record.name, result: record.result })),
    { sourceText },
  );
  if (submitted) {
    emitExtractionTelemetry(node, currentFlowState(run), submitted, ctx.emit, {
      dropped,
      slotSources,
    });
  }
}
