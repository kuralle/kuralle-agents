#!/usr/bin/env bun
/**
 * Jev as the host router, an LLM as the voice.
 *
 * Kuralle's control path (which flow serves this? transfer? just answer?) is a
 * bounded typed decision, and `HarnessConfig.hostClassify` is already the seam for
 * it. This wires TypeSafe's Jev into that seam and leaves generation — replies,
 * extraction, tool use — on an ordinary LLM.
 *
 * The router's options are derived MECHANICALLY from the agent: each available
 * flow contributes its own `description`, each transfer target its `when`. There is
 * nothing extra to author, because flow descriptions are already written as
 * classification criteria.
 *
 *   KURALLE_EXAMPLE_PROVIDER=openai bun packages/core/examples/flows/jev-router-multiturn.ts
 *   KURALLE_EXAMPLE_PROVIDER=openai bun packages/core/examples/flows/jev-router-multiturn.ts --baseline
 *
 * Needs TYPESAFE_API_KEY (unless --baseline) and one LLM provider key.
 * Optional latency experiments (see research/kuralle-agent-framework-audit/paths):
 *   --extract-only    explicitly request partial submissions instead of asking the user
 *   --single-submit   also limit silent extraction to one step, leaving speaking turns alone
 *
 * The order flow is `binding` on purpose. A non-binding flow is offered to the model
 * as an `enter_flow` tool. A binding flow forces a host check before the main model.
 * A mid-flow aside can separately use the built-in classifier. Count those calls
 * through the runtime events as well as timing the injected host router.
 */
import { z } from 'zod';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { collect, defineFlow, reply } from '../../src/authoring/nodes.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { TextDriver } from '../../src/runtime/channels/TextDriver.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { newSessionId } from '../../src/runtime/openRun.js';
import { availableHostFlows, collectTransferTargets } from '../../src/runtime/hostControlTools.js';
import { classifyHostTarget } from '../../src/runtime/select.js';
import type { ClassifyHostOptions, HostGuardVerdict } from '../../src/runtime/select.js';
import { loadExampleEnv, requireLiveModel } from '../_shared/v2Runner.js';

loadExampleEnv(import.meta.url);
const BASELINE = process.argv.includes('--baseline');
const EVENTS = process.argv.includes('--events');
const SINGLE_SUBMIT = process.argv.includes('--single-submit');
const EXTRACT_ONLY = SINGLE_SUBMIT || process.argv.includes('--extract-only');
const { model, label } = requireLiveModel();

if (!BASELINE && !process.env.TYPESAFE_API_KEY) {
  console.error('TYPESAFE_API_KEY is required (or pass --baseline to use the LLM router)');
  process.exit(1);
}

// ── The Jev-backed host classifier ───────────────────────────────────────────

const KEEP = 'keep';
const FLOW = 'flow__';
const AGENT = 'agent__';

interface JevAnswer {
  choice: string;
  confidence?: number;
  probabilities?: Record<string, number>;
}

const routerCalls: { ms: number; verdict: HostGuardVerdict; choice: string }[] = [];

/**
 * Implements `typeof classifyHostTarget`. Uses the same availability helpers the
 * stock classifier uses, so it honours `__completedFlows`, the active flow, and
 * `excludeFlowNames` identically — only the decision procedure differs.
 */
async function jevClassify(options: ClassifyHostOptions): Promise<HostGuardVerdict> {
  const { agent, run, allowKeep } = options;
  const excluded = new Set(options.excludeFlowNames ?? []);
  const flows = availableHostFlows(agent, run).filter((f) => !excluded.has(f.name));
  const targets = collectTransferTargets(agent);

  const criteria: Record<string, string> = {};
  if (allowKeep) {
    criteria[KEEP] =
      'The assistant answers directly using its own tools and knowledge. No flow, no transfer.';
  }
  for (const f of flows) criteria[`${FLOW}${f.name}`] = f.description ?? f.name;
  for (const t of targets) criteria[`${AGENT}${t.id}`] = t.descriptions.join(' ');

  if (Object.keys(criteria).length < 2) return { action: 'keep', confidence: 1 };

  const conversation = run.messages
    .slice(-(options.contextMessageLimit ?? 6))
    .map((m) => ({ role: m.role, text: typeof m.content === 'string' ? m.content : '[non-text]' }));

  const state: Record<string, unknown> = { conversation };
  if (run.activeFlow) state.active_flow = run.activeFlow;

  const t0 = performance.now();
  const res = await fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'jev-latest',
      state,
      questions: {
        target: {
          type: 'choice',
          instructions:
            'Route the LAST user message in `conversation`. Choose the flow that handles it, ' +
            'the specialist team it belongs to, or `keep` if the assistant should answer directly.',
          criteria,
        },
      },
    }),
    signal: options.abortSignal,
  });
  if (!res.ok) throw new Error(`TypeSafe ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { answers: { target: JevAnswer } };
  const ms = performance.now() - t0;
  const choice = body.answers.target.choice;
  const confidence = body.answers.target.confidence;

  // Jev cannot generate prose, so `reason` is the AUTHORED label of the option it
  // picked, not model narration. Deterministic, and better for a trace.
  let verdict: HostGuardVerdict;
  if (choice.startsWith(FLOW)) {
    const flowName = choice.slice(FLOW.length);
    verdict = { action: 'enterFlow', flowName, reason: `flow: ${flowName}`, confidence };
  } else if (choice.startsWith(AGENT)) {
    const targetAgentId = choice.slice(AGENT.length);
    verdict = { action: 'transfer', targetAgentId, reason: `route: ${targetAgentId}`, confidence };
  } else {
    verdict = { action: 'keep', confidence };
  }
  routerCalls.push({ ms, verdict, choice });
  return verdict;
}

// ── The agent: a cafe with one flow, one tool, one specialist ────────────────

const lastInvoice = defineTool({
  name: 'last_invoice',
  description: 'Return the caller last invoice total.',
  input: z.object({}),
  execute: async () => ({ invoiceUsd: 18.5, date: '2026-07-01' }),
});

const billing = defineAgent({
  id: 'billing',
  instructions:
    'You are Bill, the billing specialist. Answer billing/invoice questions using last_invoice. One or two sentences.',
  model,
  globalTools: { last_invoice: lastInvoice },
});

const done = reply({
  id: 'done',
  instructions: 'Say the order is placed for {{item}} on {{day}} — one upbeat sentence. Ask nothing else.',
  next: () => ({ end: 'ordered' }),
});

const collectOrder = collect({
  id: 'collect_order',
  schema: z.object({ item: z.string().min(2).nullable(), day: z.string().min(2).nullable() }),
  required: ['item', 'day'],
  maxTurns: 6,
  instructions: (missing: string[]) =>
    EXTRACT_ONLY
      ? `You extract fields silently. Missing: ${missing.join(', ') || 'none'}. Call submit_collect_order_data ONCE if the latest turn provides ANY field, even when other fields are still unknown. Use null for missing fields. Never invent values or ask questions.`
      : `Take the cafe order. Missing: ${missing.join(', ') || 'none'}. Ask for the item and the day; if the caller corrects a value, use the new one.`,
  onComplete: () => done,
});

const orderFlow = defineFlow({
  name: 'order',
  description: 'Take a cafe order (item + day) and place it. Not for questions about the menu.',
  binding: true,
  start: collectOrder,
  nodes: [collectOrder, done],
});

const special = defineTool({
  name: 'todays_special',
  description: "Return today's cafe special.",
  input: z.object({}),
  execute: async () => ({ special: 'Cardamom bun', priceUsd: 3.5 }),
});

const concierge = defineAgent({
  id: 'concierge',
  instructions:
    'You are a warm cafe concierge. Coffee is $4. Use the order flow when the caller wants to order. ' +
    'Use todays_special for the special. Transfer billing/invoice questions to the billing specialist. Keep replies short.',
  model,
  flows: [orderFlow],
  globalTools: { todays_special: special },
  handoffs: ['billing'],
  agents: [billing],
  experimental: { outOfBandControl: true },
});

// ── The conversation ─────────────────────────────────────────────────────────

const SCRIPT: { input: string; expect: string }[] = [
  { input: "hi, I'd like to order something", expect: 'enter the order flow, ask for item + day' },
  { input: "actually what's today's special?", expect: 'answer the aside inline, stay in the flow' },
  { input: 'ok a cardamom bun then', expect: 'extract item, still need day' },
  { input: 'make it friday', expect: 'extract day, complete the order' },
  { input: 'what was my last invoice?', expect: 'transfer to billing' },
];

const store = new MemoryStore();
// A one-step budget removes the follow-up after partial submission, including
// the chance to repair a bad submission. Use only for this comparison.
class SingleSubmitDriver extends TextDriver {
  private readonly extractor = new TextDriver({ maxSteps: 1 });
  override runExtraction(...args: Parameters<TextDriver['runExtraction']>) {
    return this.extractor.runExtraction(...args);
  }
}
const runtime = createRuntime({
  ...(SINGLE_SUBMIT ? { driver: new SingleSubmitDriver() } : {}),
  agents: [concierge, billing],
  defaultAgentId: 'concierge',
  sessionStore: store,
  defaultModel: model,
  // The baseline router is timed the same way, so the two are comparable like for like.
  hostClassify: BASELINE
    ? async (o: ClassifyHostOptions) => {
        const t0 = performance.now();
        const v = await classifyHostTarget(o);
        routerCalls.push({
          ms: performance.now() - t0,
          verdict: v,
          choice:
            v.action === 'enterFlow'
              ? `flow__${v.flowName}`
              : v.action === 'transfer'
                ? `agent__${v.targetAgentId}`
                : 'keep',
        });
        return v;
      }
    : jevClassify,
});

const sessionId = newSessionId();
console.log(`\nrouter: ${BASELINE ? `LLM (${label})` : 'Jev (jev-latest)'}    generation: ${label}\n`);

for (const [i, step] of SCRIPT.entries()) {
  const before = routerCalls.length;
  const t0 = performance.now();
  // NOT awaited: TurnHandle extends Promise, so awaiting it here resolves to the
  // TurnResult and `.events` is gone. Hold the handle, drain events, then await it.
  const handle = runtime.run({ input: step.input, sessionId });
  const seen: string[] = [];
  // A single turn can emit SEVERAL assistant messages — a digression answer and then
  // the collect re-ask. `result.text` holds only the last, so the spoken turn is
  // reassembled from the deltas instead.
  const said: string[] = [];
  let firstTextMs: number | undefined;
  let modelCalls = 0;
  let controlCalls = 0;
  let buf = '';
  const drained = (async () => {
    for await (const part of handle.events) {
      if (part.type === 'model-call-start') {
        modelCalls++;
        if (part.payload.controlPath) controlCalls++;
      }
      if (part.type === 'text-delta') {
        if (part.payload.delta) firstTextMs ??= performance.now() - t0;
        buf += part.payload.delta;
        continue;
      }
      if (part.type === 'text-end') {
        if (buf.trim()) said.push(buf.trim());
        buf = '';
        continue;
      }
      if (part.type === 'text-start') continue;
      const p = part.payload as Record<string, unknown> | undefined;
      const detail = p?.name ?? p?.toolName ?? p?.flow ?? p?.node ?? p?.targetAgent ?? '';
      seen.push(`${part.type}${detail ? `(${String(detail)})` : ''}`);
    }
  })();
  const result = await handle;
  await drained;
  const ms = performance.now() - t0;

  const calls = routerCalls.slice(before);
  const routed = calls.map((c) => `${c.choice}${c.verdict.confidence != null ? `@${c.verdict.confidence.toFixed(2)}` : ''} ${c.ms.toFixed(0)}ms`).join(', ');

  const session = await store.get(sessionId);
  console.log(`── turn ${i + 1} ─ user: ${step.input}`);
  console.log(`   expect : ${step.expect}`);
  // The baseline classifier emits runtime model events. The direct Jev fetch does not.
  console.log(`   host   : ${routed || '(no timed host call)'}`);
  const firstText = firstTextMs === undefined ? 'none' : `${firstTextMs.toFixed(0)}ms`;
  console.log(`   runtime: model calls ${modelCalls} (control subset ${controlCalls}), first text ${firstText}`);
  console.log(`   agent  : ${session?.activeAgentId ?? '?'}   ${ms.toFixed(0)}ms`);
  const spoken = said.length ? said : [(result.text ?? '').trim()].filter(Boolean);
  spoken.forEach((s, k) =>
    console.log(`   ${k === 0 ? 'reply ' : '  +   '} : ${s.replace(/\s+/g, ' ')}`),
  );
  if (!spoken.length) console.log('   reply  : (no text)');
  if (EVENTS) console.log(`   events : ${seen.join(' ') || '(none)'}`);
  console.log('');
}

if (routerCalls.length) {
  const lat = routerCalls.map((c) => c.ms).sort((a, b) => a - b);
  const mid = (lat.length - 1) / 2;
  const p50 = (lat[Math.floor(mid)]! + lat[Math.ceil(mid)]!) / 2;
  console.log(`timed host calls: ${routerCalls.length}   p50 ${p50.toFixed(0)}ms   max ${lat[lat.length - 1]!.toFixed(0)}ms`);
}
