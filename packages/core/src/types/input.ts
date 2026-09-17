/**
 * Input provenance (blueprint §4.1).
 *
 * How a turn's input relates to the run's flow is a FACT about how the input was
 * accepted, not something to be recovered later by inspecting which mutable queue
 * the message happens to sit in. `openRun` already knows — it is the code that
 * chooses between `setPendingUserInput` and appending to `runState.messages` — so
 * it states the relation once and the flow engine reads it.
 *
 * The boolean this replaces (`consumedPendingInput`) could not tell a flow's own
 * opening message apart from a genuine mid-collect aside on the headless
 * transport, because a `kind: 'flow'` run is minted with `activeFlow` already set
 * and its opener therefore arrives as pending input like any later answer.
 */

export type InputOrigin =
  /** A turn on an ongoing conversation run. */
  | 'conversation_turn'
  /** The input that opened a `kind: 'flow'` run. */
  | 'flow_start'
  /** A turn delivered to a run already suspended inside a flow. */
  | 'flow_resume'
  | 'signal'
  | 'scheduled_wake'
  | 'recovery';

export type FlowRelation =
  /** No flow was active when this input was accepted. */
  | { kind: 'none' }
  /** This input is the message that entered `flowId`. Never an aside from it. */
  | { kind: 'starts'; flowId: string }
  /** This input answers a specific suspended node. */
  | { kind: 'answers'; flowId: string; nodeId: string }
  /** A later conversational turn taken while `flowId` is active — the only relation
   *  that may be reclassified as a digression. */
  | { kind: 'in_flow_turn'; flowId: string };

export interface InputEnvelope {
  readonly origin: InputOrigin;
  readonly flowRelation: FlowRelation;
}

/**
 * Blueprint §4.2. The ONLY condition under which an active flow may be left because
 * of what the user said. Every `false` here is a flow that survives.
 *
 * `extractionAdvanced` folds "extraction made progress or the node is now satisfied":
 * an input that moved the collect forward is an answer whatever else it also was.
 */
export function mayCheckDigression(
  input: InputEnvelope | undefined,
  activeFlowName: string,
  extractionAdvanced: boolean,
): boolean {
  // No envelope means the caller has not been migrated. Refuse to guess: a missing
  // provenance record is not evidence of an aside, and inferring one is the defect
  // this type exists to remove.
  if (!input) return false;
  if (input.origin === 'flow_start' || input.origin === 'flow_resume') return false;
  if (input.origin === 'signal' || input.origin === 'scheduled_wake' || input.origin === 'recovery') {
    return false;
  }
  if (input.flowRelation.kind !== 'in_flow_turn') return false;
  if (input.flowRelation.flowId !== activeFlowName) return false;
  if (extractionAdvanced) return false;
  return true;
}
