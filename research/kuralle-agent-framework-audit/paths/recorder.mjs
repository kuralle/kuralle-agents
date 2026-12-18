// Elapsed times are relative to runtime.run. Store spans may overlap model or tool spans.
import { MemoryStore } from '../../../packages/core/dist/session/stores/MemoryStore.js';
import { createOpenAI } from '@ai-sdk/openai';
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const now = () => performance.now();
const round = (n) => Math.round(n * 1000) / 1000;
const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 3, text: 3 } };
const finish = (unified) => ({ unified, raw: undefined });
export const answer = 'The menu code is BLUE. It is valid today.';

export function recorder(config) {
  let start, setup;
  const timeline = [],
    store = [],
    requests = [],
    spans = [],
    errors = [],
    pending = [],
    outputParts = [];
  const at = () => round(now() - start);
  let first = null,
    last = null,
    pause,
    host = 0,
    controls = 0,
    models = 0,
    input = 0,
    generated = 0;
  const mark = (name, detail) => timeline.push([at(), name, ...(detail === undefined ? [] : [detail])]);
  async function measure(group, name, work) {
    const span = [at(), name];
    group.push(span);
    try {
      return await work();
    } finally {
      span.push(at());
    }
  }
  const timed = (name, work) => measure(spans, name, work);
  class Metered extends MemoryStore {
    get(id) {
      return measure(store, 'get', async () => {
        if (config.store) await sleep(config.store);
        return super.get(id);
      });
    }
    save(session) {
      return measure(store, 'save', async () => {
        if (config.store) await sleep(config.store);
        return super.save(session);
      });
    }
  }
  const steps = [];
  const take = async (method, opts) => {
    const step = steps.shift();
    assert.ok(step, 'unexpected ' + method);
    const req = {
      at: at(),
      method,
      tools: opts.tools?.map((t) => t.name) ?? [],
      promptChars: JSON.stringify(opts.prompt).length,
    };
    requests.push(req);
    if (config.model) await sleep(config.model);
    req.ready = at();
    if (method === 'generate') {
      assert.ok(step.object !== undefined, 'expected structured response');
      return {
        content: [{ type: 'text', text: JSON.stringify(step.object) }],
        finishReason: finish('stop'),
        usage,
        warnings: [],
      };
    }
    const chunks = [];
    if (step.calls) {
      for (const [toolName, args = {}] of step.calls) {
        assert.ok(req.tools.includes(toolName), 'tool not offered: ' + toolName);
        chunks.push({
          type: 'tool-call',
          toolCallId: crypto.randomUUID(),
          toolName,
          input: JSON.stringify(args),
        });
      }
    } else if (step.text) {
      chunks.push({ type: 'text-start', id: 't' });
      for (const delta of step.text.split(/(?<=\. )/))
        chunks.push({ type: 'text-delta', id: 't', delta });
      chunks.push({ type: 'text-end', id: 't' });
    } else assert.equal(step.text, '');
    chunks.push({ type: 'finish', usage, finishReason: finish(step.calls ? 'tool-calls' : 'stop') });
    return {
      stream: simulateReadableStream({
        chunks,
        initialDelayInMs: null,
        chunkDelayInMs: config.chunk || null,
      }),
    };
  };
  const model = config.live
    ? wrapLanguageModel({
        model: createOpenAI({
          baseURL: 'https://api.openai.com/v1',
          fetch: async (url, init) => {
            const body = JSON.parse(init.body);
            assert.equal(body.model, 'gpt-6-luna');
            assert.equal(body.reasoning?.effort, 'none');
            assert.equal(body.store, false);
            const req = {
              at: at(),
              model: body.model,
              effort: body.reasoning.effort,
              method: body.stream ? 'stream' : 'generate',
              tools: body.tools?.map((t) => t.name) ?? [],
              promptChars: JSON.stringify(body.input ?? '').length,
            };
            requests.push(req);
            const res = await fetch(url, init);
            req.headers = at();
            req.status = res.status;
            return res;
          },
        })('gpt-6-luna'),
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { openai: { reasoningEffort: 'none', store: false } } },
        }),
      })
    : new MockLanguageModelV3({
        doStream: (opts) => take('stream', opts),
        doGenerate: (opts) => take('generate', opts),
      });
  function observe(part) {
    const p = part.payload;
    switch (part.type) {
      case 'text-delta':
        if (p.delta.trim()) {
          first ??= at();
          last = at();
        }
        outputParts.push(p.delta);
        break;
      case 'model-call-start':
        models++;
        if (p.controlPath) controls++;
        break;
      case 'model-call-end':
        input += p.inputTokens ?? 0;
        generated += p.outputTokens ?? 0;
        if (p.finishReason === 'error') errors.push('model-error');
        break;
      case 'paused':
        pause = p.interrupt;
        break;
      case 'error':
        errors.push('client-error');
        break;
      case 'turn-incomplete':
        errors.push('incomplete');
        break;
    }
    const detail =
      p?.toolName ??
      p?.targetAgent ??
      p?.nodeName ??
      p?.flow ??
      p?.name ??
      p?.waitingFor ??
      p?.finishReason ??
      (p?.controlPath ? 'control' : undefined);
    mark(part.type, detail);
  }
  const totals = (arr, name) =>
    round(arr.filter((x) => !name || x[1] === name).reduce((sum, [a, , b]) => sum + (b - a), 0));
  return {
    sessionStore: new Metered(),
    model,
    steps,
    timed,
    pending,
    mark,
    reset(initial) {
      setup = structuredClone(initial);
      for (const a of [timeline, store, requests, spans, errors, pending, outputParts]) a.length = 0;
      first = last = null;
      pause = undefined;
      host = controls = models = input = generated = 0;
    },
    request(method) {
      const req = { at: at(), method };
      requests.push(req);
      return () => {
        req.ready = at();
      };
    },
    host() {
      host++;
    },
    async record(rt, options) {
      start = now();
      const handle = rt.run({ ...options, abortSignal: AbortSignal.timeout(30000) });
      for await (const part of handle.events) observe(part);
      await handle;
      const ms = at();
      const counts = {
        reads: store.filter((s) => s[1] === 'get').length,
        writes: store.filter((s) => s[1] === 'save').length,
      };
      const activeOps = store.length,
        calls = requests.length;
      await Promise.all(pending);
      const text = outputParts.join('');
      const row = {
        setup,
        ms,
        first,
        last,
        ...counts,
        storeMs: totals(store.slice(0, activeOps)),
        models,
        controls,
        host,
        calls,
        tools: timeline.filter((e) => e[1] === 'tool-call').map((e) => e[2]),
        errors,
        ...(config.live ? { input, generated, text } : {}),
        timeline,
        requests,
        spans,
        store,
      };
      return { row, pause, text, runId: await handle.runId };
    },
  };
}
