import { apps } from '../apps/index.js';
import { createAgentModel, createJudgeModel } from '../platform/models.js';
import { runGuardCases, runScenarios } from './run-scenarios.js';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

const requested = process.argv.slice(2).filter((argument) => argument !== '--transcripts');
const showAll = process.argv.includes('--transcripts');
const modules = Object.values(apps).filter((module) => requested.length === 0 || requested.includes(module.id));
if (modules.length === 0) throw new Error(`Unknown app. Choose from: ${Object.keys(apps).join(', ')}`);

const agentModel = createAgentModel(required('OPENAI_API_KEY'));
const judgeModel = createJudgeModel(required('PARASAIL_API_KEY'));

const reports = await Promise.all(
  modules.map(async (module) => {
    const [results, guard] = await Promise.all([
      runScenarios({ module, lessons: [], agentModel, judgeModel }),
      runGuardCases(module, agentModel),
    ]);
    return { module, results, guard };
  }),
);

let failures = 0;
for (const { module, results, guard } of reports) {
  console.log(`\n${module.id}`);
  const wrong = guard.filter(({ expected, actual }) => expected !== actual);
  failures += wrong.length;
  console.log(`  ${wrong.length === 0 ? 'PASS' : 'FAIL'}  output guard, ${guard.length} cases`);
  for (const { text, expected } of wrong) console.log(`        should ${expected}: ${text}`);
  for (const result of results) {
    if (!result.passed) failures += 1;
    console.log(`  ${result.passed ? 'PASS' : 'FAIL'}  ${result.overall.toFixed(2)}  ${result.name}`);
    for (const problem of result.problems) console.log(`        ${problem}`);
    if (showAll || !result.passed) {
      console.log(`        tools: ${result.toolsCalled.join(', ') || 'none'}`);
      for (const turn of result.transcript) console.log(`        ${turn.role === 'user' ? 'customer' : 'agent   '} | ${turn.content}`);
      console.log(`        judge: ${result.verdict.summary}`);
    }
  }
}
if (failures > 0) process.exitCode = 1;
