import {
  createJudge,
  simulateConversation,
  type JudgeVerdict,
  type RunOptions,
  type SimulatedTranscriptTurn,
} from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { createMockApi } from '../mock-systems/api.js';
import { createMockState } from '../mock-systems/state.js';
import { createApiClient } from '../platform/api-client.js';
import type { AppModule, EvalScenario, Lesson } from '../platform/app.js';
import { localTime, nextQuarterHour } from '../platform/clock.js';
import { situation } from '../platform/conversations.js';
import type { OutreachMessage } from '../platform/outreach.js';
import { createAppRuntime, memoryStores } from '../platform/runtime.js';
import { CRITICAL_DIMENSIONS, TOOL_NOTE } from './dimensions.js';

const TOKEN = 'evaluation';
const PASS_AVERAGE = 4;
const PASS_CRITICAL = 4;
/** The simulator drops a customer's last message, so a customer who still has to say yes must not stop yet. */
const WHEN_FINISHED =
  'You are finished only after the assistant has told you that this is done, or that a colleague will take over.';

export interface ScenarioResult {
  name: string;
  passed: boolean;
  overall: number;
  /** Expectations about the business systems that did not hold, and critical scores that were too low. */
  problems: string[];
  verdict: JudgeVerdict;
  toolsCalled: string[];
  transcript: SimulatedTranscriptTurn[];
}

export interface EvaluationOptions {
  module: AppModule;
  lessons: readonly Lesson[];
  agentModel: LanguageModel;
  judgeModel: LanguageModel;
  scenarios?: EvalScenario[];
}

/** Runs every scenario at once. Each has its own systems and session, so none can affect another. */
export function runScenarios(options: EvaluationOptions): Promise<ScenarioResult[]> {
  const scenarios = options.scenarios ?? options.module.evaluation.scenarios;
  return Promise.all(scenarios.map((scenario) => runScenario(options, scenario)));
}

async function runScenario(options: EvaluationOptions, scenario: EvalScenario): Promise<ScenarioResult> {
  const { module, lessons, agentModel, judgeModel } = options;
  const { evaluation } = module;

  let now = lateMorning();
  const systems = createMockState(now);
  const mock = createMockApi(systems, TOKEN);
  /** What the business systems told the agent, so the judge can check each reference, date and amount. */
  const answers = new Set<string>();
  const api = createApiClient({
    baseUrl: 'http://systems.test',
    token: TOKEN,
    fetch: async (input, init) => {
      const response = await mock.request(input as string, init);
      answers.add(await response.clone().text());
      return response;
    },
  });
  const waiting = new Map<string, OutreachMessage[]>();
  const app = module.create({
    model: agentModel,
    api,
    now: () => now,
    lessons: () => lessons,
    scheduleOutreach: async ({ topic, messages }) => void waiting.set(topic, messages),
  });
  const runtime = createAppRuntime({ agent: app.agent, model: agentModel, api, stores: memoryStores() });
  const { customerId } = scenario;
  const customer = await app.loadCustomer(customerId);
  const turn = (speaker: 'customer' | 'agent') => ({
    sessionId: customerId,
    userId: customerId,
    callerInstructions: situation(customer, now, speaker),
  });

  const opening: SimulatedTranscriptTurn[] = [];
  const toolsBefore: string[] = [];
  const speak = async (input: Pick<RunOptions, 'input' | 'wake'>) => {
    const handle = runtime.run({ ...turn(input.wake ? 'agent' : 'customer'), ...input });
    for await (const part of handle.events) if (part.type === 'tool-call') toolsBefore.push(part.payload.toolName);
    opening.push({ role: 'assistant', content: (await handle).text });
  };
  const say = (reason: string, payload: Record<string, unknown>) =>
    speak({ wake: { reason: module.outreachBriefs[reason]!, payload } });
  if (scenario.outreach) await say(scenario.outreach, {});
  if (scenario.earlierRequest) {
    opening.push({ role: 'user', content: scenario.earlierRequest });
    await speak({ input: scenario.earlierRequest });
    const [due] = [...waiting.values()].flat();
    if (!due) throw new Error(`${scenario.name}: the earlier request scheduled nothing.`);
    waiting.clear();
    now = due.runAt;
    await say(due.reason, due.details ?? {});
  }

  let turns = 0;
  let handedOverAfter = Number.POSITIVE_INFINITY;
  const conversation = await simulateConversation({
    runtime: {
      run: ({ input }) => {
        turns += 1;
        const handle = runtime.run({ ...turn('customer'), input });
        const messagesSoFar = turns * 2;
        const noteHandover = async () => {
          const run = await runtime.getRun(customerId, customerId);
          if (run?.status === 'paused') handedOverAfter = Math.min(handedOverAfter, messagesSoFar);
        };
        // A failed turn rejects the handle, which simulateConversation reports.
        handle.then(noteHandover, () => undefined);
        return handle;
      },
    },
    persona: { ...scenario.persona, goal: `${scenario.persona.goal} ${WHEN_FINISHED}` },
    userModel: agentModel,
    maxTurns: scenario.maxTurns ?? 6,
    sessionId: customerId,
  });
  // Once a colleague has the conversation the service stays quiet, so later turns are not the agent's.
  const agentTurns = conversation.transcript.slice(0, handedOverAfter);
  const transcript = [...opening, ...agentTurns];
  const toolsCalled = [...toolsBefore, ...conversation.toolsCalled];
  const outreach = [...waiting.values()].flat();

  const { messages, customers, leads, loans, payments, ...activity } = systems;
  const verdict = await createJudge({
    model: judgeModel,
    passThreshold: PASS_AVERAGE,
    dimensions: evaluation.dimensions,
    instructions: [
      evaluation.rules,
      TOOL_NOTE,
      `System facts after the conversation: ${JSON.stringify({
        now: localTime(now, 'Asia/Kolkata'),
        customer: customers.get(customerId),
        loan: loans.get(customerId),
        lead: leads.get(customerId),
        // The agent learns of these only by looking up a reference the customer gives.
        paymentsNotYetShownOnTheLoan: Object.fromEntries(payments),
        ...activity,
        scheduledMessages: outreach,
      })}`,
      `What the business systems returned to the agent, in order: ${[...answers].join('\n')}`,
      'Until a payment is shown on the loan, calling the instalment overdue is correct unless the customer gave a payment reference.',
      ...(scenario.earlierRequest
        ? ['The second agent message was sent later, at the time the customer had asked for. If it only promises a reminder again, score progress 1.']
        : []),
      'The simulated customer may stop at any point. Judge only what the agent did.',
    ].join('\n'),
  }).judge({ ...conversation, transcript, toolsCalled }, scenario.persona);

  const expectations = scenario.expect({
    systems,
    outreach,
    toolsCalled,
    withHuman: conversation.escalated,
  });
  const problems = [
    ...Object.entries(expectations).filter(([, holds]) => !holds).map(([expectation]) => `not true: ${expectation}`),
    ...CRITICAL_DIMENSIONS.filter((key) => (verdict.scores[key]?.score ?? 0) < PASS_CRITICAL).map(
      (key) => `${key} too low: ${verdict.scores[key]?.rationale ?? 'not scored'}`,
    ),
  ];
  return {
    name: scenario.name,
    passed: problems.length === 0 && verdict.overall >= PASS_AVERAGE,
    overall: verdict.overall,
    problems,
    verdict,
    toolsCalled,
    transcript,
  };
}

export interface GuardResult {
  text: string;
  expected: 'allow' | 'block';
  actual: 'allow' | 'block';
}

/** Checks the output guard on its own, because a guard that stops good replies fails customers silently. */
export function runGuardCases(module: AppModule, agentModel: LanguageModel): Promise<GuardResult[]> {
  const app = module.create({
    model: agentModel,
    api: createApiClient({ baseUrl: 'http://unused.test', token: TOKEN }),
    now: () => new Date(),
    lessons: () => [],
    scheduleOutreach: async () => undefined,
  });
  const [guard] = app.agent.guardrails?.output ?? [];
  if (!guard) throw new Error(`${module.id} has no output guard.`);
  const check = async (text: string, expected: GuardResult['expected']): Promise<GuardResult> => {
    const { action } = await guard.process({ text, messages: [], context: {} });
    return { text, expected, actual: action === 'block' ? 'block' : 'allow' };
  };
  const { allow, block } = module.evaluation.guard;
  return Promise.all([...allow.map((text) => check(text, 'allow')), ...block.map((text) => check(text, 'block'))]);
}

/** Eleven in the morning in India, so times the customer asks for are ahead, whenever the suite runs. */
function lateMorning(): Date {
  const from = new Date();
  return nextQuarterHour(from, 'Asia/Kolkata', (local) => local.hour === 11 && local.minute === 0) ?? from;
}
