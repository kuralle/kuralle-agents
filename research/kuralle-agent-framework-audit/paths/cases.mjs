import { TextDriver } from '../../../packages/core/dist/runtime/channels/TextDriver.js';
import { MemoryTraceStore } from '../../../packages/core/dist/tracing/MemoryTraceStore.js';
import { MemorySessionEventLog } from '../../../packages/core/dist/events/SessionEventLog.js';
import { bind, mcp, pi, sqliteJournal } from './integrations.mjs';
import { loadAgentPlugin } from '../../../packages/plugins/dist/index.js';
import { wrapAiSdkTool } from '../../../packages/core/dist/tools/effect/wrapAiSdkTool.js';
import { createCagTool } from '../../../packages/tools/dist/cag/createCagTool.js';
import { AgentPrompt } from '../../../packages/core/dist/prompts/AgentPrompt.js';
import { defineExtractor } from '../../../packages/core/dist/memory/extract/defineExtractor.js';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateText } from 'ai';
import { z } from 'zod';
import {
  defineAgent,
  defineFlow,
  action,
  reply,
  collect,
  decide,
  confirmGate,
} from '../../../packages/core/dist/authoring/index.js';
import { defineTool } from '../../../packages/core/dist/tools/effect/defineTool.js';
import { defineSkill } from '../../../packages/core/dist/skills/defineSkill.js';
import { createRuntime } from '../../../packages/core/dist/runtime/Runtime.js';
import { classifyHostTarget } from '../../../packages/core/dist/runtime/select.js';
import { createInMemoryKnowledgeConfig } from '../../../packages/core/dist/runtime/grounding/inMemoryKnowledge.js';
import { InMemoryPersistentMemoryStore } from '../../../packages/core/dist/memory/blocks/InMemoryPersistentMemoryStore.js';
import { MemoryFlowDefinitionsStore } from '../../../packages/core/dist/flows/definition/stores/MemoryFlowDefinitionsStore.js';
import { rehydrateFlow } from '../../../packages/core/dist/flows/definition/index.js';
import { InMemoryFs } from '../../../packages/fs/dist/index.js';
import { answer, recorder } from './recorder.mjs';

export const groups = {
  chat: [
    'empty',
    'chat',
    'prompt-function',
    'long-history',
    'compaction',
    'wake',
    'chat-again',
    'input-block',
    'sentence-gate',
    'turn-gate',
    'goals',
  ],
  tools: ['lookup', 'global-lookup', 'supervisor', 'serial-4', 'parallel-4', 'policy-deny'],
  routing: [
    'routes-only',
    'children-only',
    'handoffs-only',
    'answer-keep',
    'answer-transfer',
    'strict-keep',
    'empty-fallback',
    'binding-empty',
    'human',
    'explicit-agent',
  ],
  flow: [
    'flow-only',
    'flow-keep',
    'flow-enter',
    'binding-keep',
    'binding-enter',
    'local-router',
    'headless',
    'headless-generated',
    'headless-action',
    'flow-and-child',
    'mixed-keep',
    'mixed-transfer',
    'mixed-binding-transfer',
    'json',
    'registered',
    'reloaded',
  ],
  input: [
    'collect-model',
    'collect-local',
    'collect-partial',
    'collect-retry',
    'collect-resume',
    'mixed-question',
    'negative',
    'confirm',
    'choice',
    'choice-model',
    'decision',
    'approval',
    'signal',
  ],
  storage: ['sql-chat', 'sql-lookup', 'sql-headless', 'sql-action'],
  integrations: [
    'pi-chat',
    'pi-tool',
    'mcp',
    'artifact',
    'plugin',
    'cag',
    'memory-blocking',
    'memory-background',
  ],
  variations: [
    'prompt-rendered',
    'tool-only',
    'flow-inline',
    'skill-fs',
    'skill-resolver',
    'skill-packaged',
    'skill-store',
    'workspace-resolver',
    'event-log',
    'trace-store',
    'image-input',
    'selected',
    'custom-loop',
    'guarded-template',
    'guarded-collect',
  ],
  context: [
    'compiled',
    'auto-search',
    'tool-search',
    'working-memory',
    'skill',
    'skill-resource',
    'workspace',
  ],
};
export const liveCases = [
  'chat',
  'lookup',
  'routes-only',
  'answer-keep',
  'answer-transfer',
  'flow-keep',
  'flow-enter',
  'binding-keep',
  'binding-enter',
  'headless',
  'headless-generated',
  'headless-action',
  'mixed-binding-transfer',
  'collect-model',
  'collect-local',
  'auto-search',
  'tool-search',
  'supervisor',
];
const scriptText = { text: answer };
const call = (name, args = {}) => ({ calls: [[name, args]] });
const route = (action) => ({
  object: {
    action,
    flowName: action === 'enterFlow' ? 'menu' : null,
    agentId: action === 'transfer' ? 'specialist' : null,
    reason: 'requested',
    confidence: 1,
  },
});
const enter = call('enter_flow', { flowName: 'menu', reason: 'requested' });
const transfer = call('transfer_to_agent', { targetAgentId: 'specialist', reason: 'requested' });
const description = 'Look up the menu code when specifically asked for the menu code.';
const definition = {
  name: 'menu',
  description,
  start: 'end',
  nodes: [{ id: 'end', kind: 'reply', response: { template: answer }, next: { end: 'done' } }],
};
const title = 'What is the menu code?';
const info =
  'The menu code is BLUE. Answer with the code only. If a tool is explicitly requested, call it first.';
const ask = 'Which day?';
const submit = call('submit_order_data', { day: 'friday' });
const direct = { kind: 'flow', flowName: 'menu' };
const done = () => ({ end: 'done' });
export async function runCase(name, config) {
  const r = recorder(config);
  const { model, steps, timed } = r;
  let cleanup;
  let dynamicDefinition = definition;
  const id = 'desk';
  const sessionId = crypto.randomUUID();
  const helper = defineAgent({
    id: 'specialist',
    description: 'Handles billing code questions',
    instructions: 'The billing code is BLUE. Reply with the code only.',
    model,
  });
  const agent = defineAgent({ id, model, instructions: info });
  const host = {
    agents: [agent, helper],
    defaultAgentId: id,
    defaultModel: model,
    sessionStore: r.sessionStore,
    hostClassify: (opts) => {
      r.host();
      return classifyHostTarget(opts);
    },
  };
  const options = { sessionId, input: title, userId: 'fixture' };
  const sql = name.startsWith('sql-') ? sqliteJournal() : null;
  const label = name;
  if (sql) {
    host.runStore = sql.runStore;
    cleanup = sql.close;
    name = name === 'sql-action' ? 'headless-action' : name.slice(4);
  }
  let expected = /blue/i,
    need = [],
    lookups = 0,
    retrievals = 0;
  const lookup = defineTool({
    name: 'lookup',
    description: 'Return the menu code.',
    input: z.object({}),
    parallelSafe: name === 'parallel-4',
    execute: () =>
      timed('lookup', async () => {
        lookups++;
        if (config.tool) await sleep(config.tool);
        return { code: 'BLUE' };
      }),
  });
  const terminal = reply({ id: 'end', instructions: info, response: () => answer, next: done });
  function flow(start = terminal, binding = false) {
    agent.flows = [
      defineFlow({
        name: 'menu',
        description,
        start,
        nodes: start === terminal ? [terminal] : [start, terminal],
        binding,
      }),
    ];
  }
  function headless(start = terminal) {
    flow(start);
    Object.assign(options, direct);
  }
  function targets() {
    agent.agents = [helper];
    agent.routes = [{ agent: helper.id, when: 'All billing code questions' }];
  }
  function bill() {
    options.input = 'Please transfer me to the billing specialist for my billing code.';
  }
  function keep() {
    options.input = 'What color is the sky on a clear day? Reply with its color only.';
  }
  function addLookup() {
    agent.tools = { lookup };
  }
  function approval(signal) {
    headless(
      action({
        id: 'wait',
        run: async (_, ctx) => {
          if (signal) {
            const value = await ctx.signal('ready', { schema: z.object({ ok: z.boolean() }) });
            assert.ok(value.ok);
          } else assert.ok((await ctx.approve({ title: 'Proceed?' })).approved);
          await ctx.tool('lookup', {});
          return terminal;
        },
      }),
    );
    addLookup();
  }
  switch (name) {
    case 'prompt-rendered':
      agent.instructions = await new AgentPrompt().role(info).render();
      steps.push(scriptText);
      break;
    case 'tool-only':
      delete agent.instructions;
      addLookup();
      steps.push(call('lookup'), scriptText);
      need = ['lookup'];
      break;
    case 'inline-headless':
    case 'flow-inline':
      agent.experimental = { outOfBandControl: false };
      flow(reply({ id: 'generate', instructions: info, next: done }));
      if (name === 'inline-headless') Object.assign(options, direct);
      else steps.push(enter);
      steps.push(scriptText);
      break;
    case 'skill-fs':
    case 'skill-resolver':
    case 'skill-packaged':
    case 'skill-store': {
      const content = '---\nname: menu\ndescription: Read the menu\n---\n' + answer;
      const skill = defineSkill({ name: 'menu', description: 'Read the menu', instructions: answer });
      if (name === 'skill-fs') {
        agent.workspace = new InMemoryFs({ '/skills/menu/SKILL.md': content });
        agent.skills = '/skills';
      }
      if (name === 'skill-resolver') agent.skills = async () => [skill];
      if (name === 'skill-store')
        agent.skills = {
          list: async () => [{ name: 'menu', description: 'Read the menu' }],
          loadBody: async () => answer,
          loadResource: async () => answer,
        };
      if (name === 'skill-packaged')
        agent.skills = [
          {
            kind: 'packaged-skill',
            id: 'menu',
            name: 'menu',
            description: 'Read the menu',
            files: {
              'SKILL.md': {
                path: 'SKILL.md',
                encoding: 'base64',
                kind: 'text',
                content: Buffer.from(content).toString('base64'),
              },
            },
          },
        ];
      steps.push(call('load_skill', { name: 'menu' }), scriptText);
      need = ['load_skill'];
      break;
    }
    case 'workspace-resolver':
      agent.workspace = async () => new InMemoryFs({ '/menu.md': answer });
      steps.push(call('workspace', { op: 'cat', path: '/menu.md' }), scriptText);
      need = ['workspace'];
      break;
    case 'event-log':
      host.eventLog = new MemorySessionEventLog();
      steps.push(scriptText);
      break;
    case 'trace-store':
      host.tracing = { enabled: true, store: new MemoryTraceStore() };
      steps.push(scriptText);
      break;
    case 'image-input':
      options.input = [
        { type: 'text', text: title },
        {
          type: 'image',
          image:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        },
      ];
      steps.push(scriptText);
      break;
    case 'selected':
      delete options.input;
      options.selection = { id: 'blue' };
      headless(
        decide({
          id: 'choose',
          instructions: 'Select a color',
          schema: z.object({ choice: z.string() }),
          choices: [
            { id: 'blue', label: 'Blue' },
            { id: 'red', label: 'Red' },
          ],
          decide: (data) => {
            assert.equal(data.choice, 'blue');
            return terminal;
          },
        }),
      );
      break;
    case 'custom-loop':
      host.driver = new TextDriver({
        modelLoop: {
          async run(_input, _state, emit) {
            r.mark('custom-loop');
            emit(answer);
          },
        },
      });
      need = ['custom-loop'];
      break;
    case 'guarded-template':
    case 'guarded-collect': {
      agent.guardrails = {
        input: [
          {
            id: 'test-block',
            process: () => {
              r.mark('input-checked');
              return { action: 'block', message: 'blocked' };
            },
          },
        ],
      };
      if (name === 'guarded-template') headless();
      else {
        headless(
          collect({ id: 'order', schema: z.object({ day: z.string() }), onComplete: () => terminal }),
        );
        options.input = 'friday';
      }
      expected = /blocked/i;
      need = ['input-checked', 'safety-blocked'];
      break;
    }
    case 'empty':
      delete agent.instructions;
      expected = /^$/;
      break;
    case 'chat':
    case 'chat-again':
      steps.push(scriptText);
      break;
    case 'prompt-object':
      agent.instructions = new AgentPrompt().role(info);
      steps.push(scriptText);
      break;
    case 'prompt-async':
      agent.instructions = async () => info;
      steps.push(scriptText);
      break;
    case 'wake-empty':
      delete options.input;
      options.wake = { reason: 'Say hello' };
      steps.push(scriptText);
      break;
    case 'prompt-function':
      agent.instructions = () => info;
      steps.push(scriptText);
      break;
    case 'compaction':
      host.compaction = { triggerTokens: 1, keepRecentMessages: 2 };
      options.seedMessages = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'earlier menu query',
      }));
      steps.push(scriptText, { object: 'Short summary.' });
      need = ['context-compacted'];
      break;
    case 'long-history':
      options.seedMessages = Array.from({ length: 100 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'history '.repeat(60),
      }));
      steps.push(scriptText);
      break;
    case 'wake':
      options.seedMessages = [{ role: 'user', content: 'Tell me the menu code later.' }];
      delete options.input;
      options.wake = { reason: 'Announce the menu code' };
      steps.push(scriptText);
      need = ['wake'];
      break;
    case 'input-block':
      agent.guardrails = {
        input: [{ id: 'block', process: () => ({ action: 'block', message: 'blocked' }) }],
      };
      expected = /blocked/i;
      need = ['safety-blocked'];
      break;
    case 'sentence-gate':
    case 'turn-gate':
      agent.guardrails = {
        output: [
          { id: 'pass', streamGranularity: name.split('-')[0], process: () => ({ action: 'allow' }) },
        ],
      };
      steps.push(scriptText);
      break;
    case 'goals':
      host.trackGoals = true;
      steps.push(scriptText, { object: { add: [{ topic: 'menu', note: null }], resolve: [] } });
      break;
    case 'lookup':
    case 'global-lookup':
    case 'serial-4':
    case 'parallel-4':
    case 'policy-deny': {
      agent.instructions =
        'You must call lookup to get the menu code. Reply with the resulting code only.';
      if (name === 'global-lookup') agent.globalTools = { lookup };
      else addLookup();
      if (name === 'policy-deny') {
        agent.policy = { decide: () => ({ kind: 'deny', reason: 'restricted' }) };
        expected = /restricted/;
      }
      steps.push(
        { calls: Array.from({ length: name.endsWith('-4') ? 4 : 1 }, () => ['lookup', {}]) },
        name === 'policy-deny' ? { text: 'restricted' } : scriptText,
      );
      break;
    }
    case 'supervisor':
      agent.instructions =
        'You must call ask_supervisor to learn the menu code. Reply with its code only.';
      agent.tools = {
        ask_supervisor: defineTool({
          name: 'ask_supervisor',
          description: 'Ask the menu supervisor',
          input: z.object({}),
          execute: () =>
            timed('supervisor', async () => ({
              code: (await generateText({ model, prompt: info + ' ' + title, maxRetries: 0 })).text,
            })),
        }),
      };
      steps.push(call('ask_supervisor'), { object: 'BLUE' }, scriptText);
      need = ['ask_supervisor'];
      break;
    case 'routes-only':
    case 'children-only':
    case 'handoffs-only':
      delete agent.instructions;
      bill();
      if (name === 'routes-only') agent.routes = [{ agent: helper.id, when: 'Billing' }];
      if (name === 'children-only') agent.agents = [helper];
      if (name === 'handoffs-only') agent.handoffs = [helper.id];
      steps.push(scriptText);
      need = ['specialist'];
      break;
    case 'answer-keep':
    case 'strict-keep':
      targets();
      keep();
      if (name === 'strict-keep') agent.routing = { dispatch: 'strict' };
      steps.push(scriptText);
      break;
    case 'answer-transfer':
      targets();
      bill();
      steps.push(transfer, scriptText);
      need = ['specialist'];
      break;
    case 'explicit-agent':
      targets();
      bill();
      options.agentId = helper.id;
      steps.push(scriptText);
      break;
    case 'empty-fallback':
      targets();
      bill();
      steps.push({ text: '' }, route('transfer'), scriptText);
      need = ['specialist'];
      break;
    case 'binding-empty':
      flow(terminal, true);
      steps.push(route('keep'), { text: '' });
      expected = /^$/;
      break;
    case 'human':
      agent.handoffs = ['human'];
      steps.push(call('transfer_to_agent', { targetAgentId: 'human', reason: 'requested' }));
      need = ['human'];
      expected = /colleague/i;
      break;
    case 'flow-only':
    case 'flow-enter':
    case 'flow-and-child':
      flow();
      if (name !== 'flow-enter') delete agent.instructions;
      if (name === 'flow-and-child') targets();
      else if (name === 'flow-enter')
        agent.instructions = 'For a menu code request you must call enter_flow to start menu.';
      steps.push(enter);
      need = ['flow-enter'];
      break;
    case 'flow-keep':
    case 'mixed-keep':
      flow();
      if (name === 'mixed-keep') targets();
      keep();
      steps.push(scriptText);
      break;
    case 'binding-keep':
    case 'binding-enter':
    case 'local-router':
      flow(terminal, true);
      if (name === 'binding-keep') {
        keep();
        steps.push(route('keep'), scriptText);
      } else {
        need = ['flow-enter'];
        if (name === 'binding-enter') steps.push(route('enterFlow'));
        else
          host.hostClassify = async () => {
            r.host();
            return { action: 'enterFlow', flowName: 'menu', confidence: 1 };
          };
      }
      break;
    case 'mixed-transfer':
    case 'mixed-binding-transfer':
      targets();
      bill();
      flow(terminal, name === 'mixed-binding-transfer');
      steps.push(name === 'mixed-binding-transfer' ? route('transfer') : transfer, scriptText);
      need = ['specialist'];
      break;
    case 'headless':
      headless();
      break;
    case 'headless-generated':
      headless(reply({ id: 'generate', instructions: info, next: done }));
      steps.push(scriptText);
      break;
    case 'headless-action':
      addLookup();
      headless(
        action({
          id: 'get',
          run: async (_, ctx) => {
            const result = await ctx.tool('lookup', {});
            assert.equal(result.code, 'BLUE');
            return terminal;
          },
        }),
      );
      break;
    case 'json':
      agent.flows = [rehydrateFlow(definition, { tools: () => undefined })];
      Object.assign(options, direct);
      break;
    case 'dynamic-headless':
    case 'registered':
    case 'reloaded':
    case 'plugin':
      host.flowDefinitionsStore = new MemoryFlowDefinitionsStore();
      if (name === 'dynamic-headless') Object.assign(options, direct);
      else {
        steps.push(enter);
        need = ['flow-enter'];
      }
      if (name === 'plugin') {
        const fs = new InMemoryFs({
          '/menu/plugin.json': JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'menu',
            version: '1.0.0',
          }),
          '/menu/flows/menu.flow.json': JSON.stringify(definition),
        });
        const loaded = await loadAgentPlugin(fs, '/menu');
        assert.ok(loaded.ok);
        dynamicDefinition = loaded.plugin.flows[0];
        assert.ok(dynamicDefinition);
      }
      break;
    case 'artifact': {
      const bound = await bind(model);
      host.agents = [bound.agent];
      host.defaultAgentId = bound.agent.id;
      options.deployment = bound.deployment;
      steps.push(scriptText);
      break;
    }
    case 'pi-chat':
    case 'pi-tool':
      host.driver = pi(r, config, name === 'pi-tool');
      if (name === 'pi-tool') addLookup();
      break;
    case 'mcp': {
      const adapter = await mcp(() => {
        lookups++;
        return { code: 'BLUE' };
      });
      agent.tools = adapter.tools;
      cleanup = adapter.close;
      steps.push(call('menu__lookup'), scriptText);
      break;
    }
    case 'cag': {
      const sources = [{ id: 'menu', getChunks: () => [{ id: 'day', text: answer }] }];
      const retriever = {
        retrieve: async () => {
          retrievals++;
          return [{ sourceId: 'menu', chunkId: 'day', rank: 1 }];
        },
      };
      agent.tools = { cag: wrapAiSdkTool('cag', createCagTool({ sources, retriever })) };
      steps.push(call('cag', { query: 'code' }), scriptText);
      break;
    }
    case 'memory-background':
    case 'memory-blocking': {
      const completion = Promise.withResolvers();
      const timeout = setTimeout(() => completion.reject(new Error('extractor did not run')), 3000);
      r.pending.push(completion.promise.finally(() => clearTimeout(timeout)));
      const extractor = defineExtractor({
        name: 'Color',
        instructions: 'Extract color',
        schema: z.string(),
        onExtracted: async () => {
          if (config.tool) await sleep(config.tool);
          r.mark('extractor-callback');
          completion.resolve();
          return 'BLUE';
        },
      });
      agent.memory = {
        extract: [extractor],
        extraction: { trigger: 'each-turn', blocking: name === 'memory-blocking' },
      };
      steps.push(scriptText, { object: { color: 'BLUE' } });
      break;
    }
    case 'collect-model':
    case 'collect-local':
    case 'collect-partial':
    case 'collect-retry':
    case 'collect-resume':
    case 'mixed-question':
    case 'negative': {
      const local = ['collect-local', 'negative', 'mixed-question'].includes(name);
      const two = ['collect-partial', 'collect-retry'].includes(name);
      agent.instructions =
        'Silently extract order details. Submit any known field using submit_order_data. Never guess.';
      options.input =
        name === 'negative'
          ? 'not friday'
          : name === 'mixed-question'
            ? 'Friday, and is the bun gluten free?'
            : two
              ? name === 'collect-retry'
                ? 'a bun for Friday'
                : 'a bun'
              : 'friday';
      const fields = { day: z.string().nullable() };
      if (two) fields.item = z.string().nullable();
      headless(
        collect({
          id: 'order',
          schema: z.object(fields),
          required: Object.keys(fields),
          resolvers: local
            ? [{ kind: 'enum_check', field: 'day', values: ['friday', 'saturday'] }]
            : undefined,
          instructions: () => 'Call submit_order_data with all known fields and null for unknown ones.',
          ask: () => ask,
          onComplete: (data) => {
            assert.equal(data.day.toLowerCase(), 'friday');
            if (two) assert.equal(data.item, 'bun');
            return terminal;
          },
        }),
      );
      if (name === 'collect-retry') steps.push(call('submit_order_data', { item: 'bun' }), submit);
      else if (two) steps.push(call('submit_order_data', { item: 'bun', day: null }));
      else if (!local) steps.push(submit);
      if (name === 'mixed-question') {
        steps.push({ text: 'The bun contains gluten.' });
        expected = /gluten.*BLUE/s;
      }
      if (name === 'collect-partial' || name === 'negative') expected = /Which day/;
      break;
    }
    case 'confirm':
      options.input = 'yes';
      headless(
        confirmGate({
          id: 'check',
          instructions: 'Proceed?',
          onConfirm: terminal,
          onDecline: { end: 'no' },
        }),
      );
      break;
    case 'choice':
    case 'choice-model':
    case 'decision': {
      const choosy = name !== 'decision';
      options.input = name === 'choice' ? 'blue' : 'the color of the sky';
      headless(
        decide({
          id: 'choose',
          instructions: 'Select blue',
          schema: z.object({ choice: z.string() }),
          choices: choosy
            ? [
                { id: 'blue', label: 'Blue' },
                { id: 'red', label: 'Red' },
              ]
            : undefined,
          decide: (data) => {
            assert.equal(data.choice, 'blue');
            return terminal;
          },
        }),
      );
      if (name !== 'choice') steps.push({ object: { choice: 'blue' } });
      break;
    }
    case 'approval':
    case 'signal':
      approval(name === 'signal');
      break;
    case 'compiled':
    case 'auto-search':
    case 'tool-search': {
      const search = name === 'tool-search';
      agent.knowledge = { autoRetrieve: !search };
      agent.instructions = search
        ? 'Always call knowledge_search with query menu and answer with only the menu code.'
        : 'Reply with the menu code from the knowledge provided.';
      host.knowledge =
        name === 'compiled'
          ? { compiled: answer }
          : createInMemoryKnowledgeConfig([{ id: 'menu', text: answer }]);
      if (host.knowledge.retriever) {
        const base = host.knowledge.retriever;
        host.knowledge.retriever = {
          retrieve: (...args) =>
            timed('retrieve', async () => {
              retrievals++;
              if (config.tool) await sleep(config.tool);
              return base.retrieve(...args);
            }),
        };
      }
      if (search) steps.push(call('knowledge_search', { query: 'menu' }));
      steps.push(scriptText);
      break;
    }
    case 'working-memory':
      agent.memory = {
        workingMemory: {
          store: new InMemoryPersistentMemoryStore(),
          autoLoad: [{ scope: 'user', key: 'USER', template: answer }],
        },
      };
      steps.push(scriptText);
      break;
    case 'skill':
    case 'skill-resource':
      agent.skills = [
        defineSkill({
          name: 'menu',
          description: 'Read the menu',
          instructions: 'Read code.md',
          resources: { 'code.md': answer },
        }),
      ];
      steps.push(call('load_skill', { name: 'menu' }));
      if (name === 'skill-resource')
        steps.push(call('read_skill_resource', { name: 'menu', path: 'code.md' }));
      steps.push(scriptText);
      break;
    case 'workspace':
      agent.workspace = new InMemoryFs({ '/menu.md': answer });
      steps.push(call('workspace', { op: 'cat', path: '/menu.md' }), scriptText);
      break;
    default:
      throw Error('Unknown scenario ' + name);
  }
  let rt = createRuntime(host);
  if (host.flowDefinitionsStore) {
    await rt.addDynamicFlows([dynamicDefinition], { agentId: id });
    if (name === 'reloaded') {
      rt = createRuntime({ ...host, agents: [{ ...agent, flows: [] }, helper] });
      await rt.loadDynamicFlows({ agentId: id });
    }
  }
  if (['approval', 'signal', 'chat-again', 'collect-resume'].includes(name)) {
    if (name === 'chat-again') steps.unshift(scriptText);
    if (name === 'collect-resume') steps.unshift({ text: 'No value' });
    const initial = await r.record(rt, { ...options, input: 'Hello' });
    assert.deepEqual(initial.row.errors, []);
    if (name === 'approval' || name === 'signal') {
      assert.ok(initial.pause);
      assert.equal(lookups, 0);
      options.signalDelivery = {
        signalId: crypto.randomUUID(),
        requestId: initial.pause.requestId,
        name: initial.pause.signalName,
        actor: { type: 'user', id: 'fixture' },
        ...(name === 'approval' ? { decision: 'approve' } : { payload: { ok: true } }),
      };
      delete options.input;
    }
    if (name === 'collect-resume') assert.equal(initial.text, ask);
    delete options.kind;
    delete options.flowName;
    options.runId = initial.runId;
    r.reset(initial.row);
  }
  const { row, text } = await r.record(rt, options).finally(async () => cleanup?.());
  const events = row.timeline.flat();
  const issues = [];
  if (!expected.test(text))
    issues.push(
      name.startsWith('guarded-') && !events.includes('input-checked')
        ? 'input processor skipped'
        : 'unexpected answer',
    );
  for (const e of need) if (!events.includes(e)) issues.push('missing ' + e);
  if (
    [
      'pi-tool',
      'mcp',
      'lookup',
      'global-lookup',
      'headless-action',
      'approval',
      'signal',
      'parallel-4',
      'serial-4',
    ].includes(name) &&
    lookups !== (name.endsWith('-4') ? 4 : 1)
  )
    issues.push('lookup count ' + lookups);
  if (name === 'policy-deny' && lookups) issues.push('policy bypass');
  if (['cag', 'auto-search', 'tool-search'].includes(name) && retrievals !== 1)
    issues.push('retrieval count ' + retrievals);
  if (
    !config.live &&
    ['skill', 'skill-resource', 'workspace', 'policy-deny', 'cag', 'mcp'].includes(name) &&
    row.tools.length === 0
  )
    issues.push('tool skipped');
  if (!config.live && steps.length) issues.push('unused steps ' + steps.length);
  if (name === 'negative' && text.includes('BLUE')) issues.push('accepted negated day');
  if (name === 'mixed-question' && !/gluten/i.test(text)) issues.push('ignored question');
  if (name === 'empty' && !text) issues.push('no response surface');
  return { name: label, ...row, ...(sql ? { sqlQueries: sql.queries() } : {}), issues };
}
