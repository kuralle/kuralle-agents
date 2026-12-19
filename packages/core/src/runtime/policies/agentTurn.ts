import type { AgentConfig } from '../../types/agentConfig.js';
import type { Session } from '../../types/session.js';
import type { ModelMessage, TelemetryOptions } from 'ai';
import type { TurnControl } from '../../types/channel.js';
import type { ToolCallRecord } from '../../types/session.js';
import type { SourceRef } from '../../types/knowledge.js';
import type { RunContext } from '../../types/run-context.js';
import type { ValidateDecision } from '../../capabilities/ValidationCapability.js';
import { appendConversationAudit } from '../../audit/record.js';
import { SAFE_DEGRADED_MESSAGE } from '../../flow/degrade.js';
import { runInputProcessors, runOutputProcessors } from '../../processors/ProcessorRunner.js';

export interface InputBlock {
  moderator: string;
  rationale: string;
  userFacingMessage: string;
}

export interface PostTurnResult {
  proceed: boolean;
  text: string;
  blockedMessage?: string;
  control?: TurnControl;
  confidence?: number;
}

function userTextProjection(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<Record<string, unknown>>)
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n');
}

// Guards must see multimodal turns too: a WhatsApp image whose CAPTION carries
// a card number is still PII; an injection attempt in a caption is still an
// injection. Project the text parts — file/image parts pass through untouched.
function latestUserMessage(messages: ModelMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') {
      return userTextProjection(message.content);
    }
  }
  return '';
}

function auditContext(ctx: RunContext) {
  return {
    sessionId: ctx.session.id,
    conversationId: ctx.session.conversationId,
    userId: ctx.session.userId,
    agentId: ctx.runState.activeAgentId,
  };
}

function recordKnowledgeCitations(ctx: RunContext, citations: SourceRef[]): void {
  for (const citation of citations) {
    appendConversationAudit(ctx.session, auditContext(ctx), {
      type: 'knowledge-citation',
      sourceId: citation.id,
      title: citation.title,
      score: citation.score,
    });
  }
}

function recordValidationDecision(ctx: RunContext, policyName: string, decision: ValidateDecision): void {
  if (decision.decision === 'block') {
    appendConversationAudit(ctx.session, auditContext(ctx), {
      type: 'safety-block',
      moderator: policyName,
      rationale: decision.rationale,
      userFacingMessage: decision.userFacingMessage ?? decision.rationale,
    });
    appendConversationAudit(ctx.session, auditContext(ctx), {
      type: 'validation',
      aggregate: 'block',
      confidence: decision.confidence,
      rationale: decision.rationale,
      moderator: policyName,
    });
    return;
  }

  if (decision.decision === 'escalate') {
    appendConversationAudit(ctx.session, auditContext(ctx), {
      type: 'escalation',
      reason: decision.escalationReason ?? 'low-confidence',
      confidence: decision.confidence,
    });
    appendConversationAudit(ctx.session, auditContext(ctx), {
      type: 'validation',
      aggregate: 'block',
      confidence: decision.confidence,
      rationale: decision.rationale,
      moderator: policyName,
    });
    return;
  }

  appendConversationAudit(ctx.session, auditContext(ctx), {
    type: 'validation',
    aggregate: decision.decision === 'rewrite' ? 'rewrite' : 'continue',
    confidence: decision.confidence,
    rationale: decision.rationale ?? '',
    moderator: policyName,
  });
}

function safeBlockedText(decision: Extract<ValidateDecision, { decision: 'block' | 'escalate' }>): string {
  return decision.userFacingMessage?.trim() || decision.rationale?.trim() || SAFE_DEGRADED_MESSAGE;
}

async function runValidationPolicies(
  ctx: RunContext,
  userMessage: string,
  assistantOutput: string,
  toolCallsMade: ToolCallRecord[],
  knowledgeCitations: SourceRef[],
): Promise<PostTurnResult> {
  const policies = ctx.validationPolicies ?? [];
  if (policies.length === 0) {
    return { proceed: true, text: assistantOutput };
  }

  if (knowledgeCitations.length > 0) {
    recordKnowledgeCitations(ctx, knowledgeCitations);
  }

  const sorted = [...policies].sort((a, b) => a.name.localeCompare(b.name));
  let current = assistantOutput;
  let lastConfidence: number | undefined;

  for (const policy of sorted) {
    const decision = await policy.validate({
      session: ctx.session,
      userMessage,
      assistantOutput: current,
      toolCallsMade,
      knowledgeCitations,
      state: ctx.runState.state,
      abortSignal: ctx.abortSignal,
      telemetry: ctx.telemetry,
    });

    recordValidationDecision(ctx, policy.name, decision);
    lastConfidence = decision.confidence;

    if (decision.decision === 'block') {
      const safe = safeBlockedText(decision);
      return {
        proceed: false,
        text: safe,
        blockedMessage: safe,
        control: { type: 'recover', reason: decision.rationale },
        confidence: decision.confidence,
      };
    }

    if (decision.decision === 'escalate') {
      const safe = safeBlockedText(decision);
      return {
        proceed: false,
        text: safe,
        blockedMessage: safe,
        control: { type: 'escalate', reason: decision.rationale, category: decision.escalationReason },
        confidence: decision.confidence,
      };
    }

    if (decision.decision === 'rewrite') {
      current = decision.rewrittenOutput;
    }
  }

  if (ctx.session.metadata) {
    ctx.session.metadata.lastValidationConfidence = lastConfidence;
  }

  return { proceed: true, text: current, confidence: lastConfidence };
}

// Screen the new user message before it can become a pending flow input,
// a routing prompt, or a persisted transcript entry.
export async function admitInput(
  agent: AgentConfig,
  session: Session,
  messages: ModelMessage[],
  abortSignal?: AbortSignal,
  telemetry?: TelemetryOptions,
): Promise<InputBlock | undefined> {
  const processors = agent.guardrails?.input ?? [];
  const policies = agent.refine ?? [];
  if (!processors.length && !policies.length) return;
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role !== 'user') index--;
  const message = messages[index];
  if (message?.role !== 'user') return;
  const original = userTextProjection(message.content);
  const result = await runInputProcessors({
    processors, input: original, messages,
    context: { session, agentId: agent.id, abortSignal, telemetry },
  });
  if (result.blocked) {
    messages.splice(index, 1);
    return { moderator: result.processorId, rationale: result.reason, userFacingMessage: result.message };
  }
  let text = result.input;
  for (const policy of [...policies].sort((a, b) => a.name.localeCompare(b.name))) {
    const decision = await policy.refine({
      session, userMessage: text, knowledgeProvider: undefined, abortSignal,
    });
    if (decision.decision === 'block') {
      messages.splice(index, 1);
      return {
        moderator: policy.name,
        rationale: decision.rationale ?? 'Input blocked',
        userFacingMessage: decision.userFacingMessage ?? decision.rationale ?? 'Input blocked',
      };
    }
    if (decision.decision === 'rewrite') text = decision.rewrittenMessage;
  }
  if (text !== original) {
    messages[index] = {
      ...message,
      content: typeof message.content === 'string'
        ? text
        : [{ type: 'text', text }, ...message.content.filter(part => part.type !== 'text')],
    };
  }
  return undefined;
}

export function announceInputBlock(ctx: RunContext, block: InputBlock): void {
  const id = crypto.randomUUID();
  const text = block.userFacingMessage;
  ctx.emit({ channel: 'internal', type: 'safety-blocked', payload: block });
  ctx.emit({ channel: 'client', type: 'text-start', payload: { id } });
  ctx.emit({ channel: 'client', type: 'text-delta', payload: { id, delta: text } });
  ctx.emit({ channel: 'client', type: 'text-end', payload: { id } });
  ctx.emit({ channel: 'internal', type: 'turn-end', payload: {} });
  ctx.runState.messages.push({ role: 'assistant', content: text });
}

export async function applyPostTurnPolicies(
  ctx: RunContext,
  assistantOutput: string,
  toolCallsMade: ToolCallRecord[] = [],
  knowledgeCitations: SourceRef[] = [],
): Promise<PostTurnResult> {
  const userMessage = latestUserMessage(ctx.runState.messages);
  const processors = ctx.outputProcessors ?? [];
  let current = assistantOutput;

  if (processors.length > 0) {
    const outcome = await runOutputProcessors({
      processors,
      text: current,
      messages: ctx.runState.messages,
      context: {
        session: ctx.session,
        agentId: ctx.runState.activeAgentId,
        toolCallHistory: toolCallsMade,
        abortSignal: ctx.abortSignal,
        telemetry: ctx.telemetry,
      },
    });
    if (outcome.blocked) {
      return {
        proceed: false,
        text: outcome.message,
        blockedMessage: outcome.message,
      };
    }
    current = outcome.text;
  }

  const citations =
    knowledgeCitations.length > 0 ? knowledgeCitations : (ctx.lastRetrievalCitations ?? []);

  return runValidationPolicies(ctx, userMessage, current, toolCallsMade, citations);
}
