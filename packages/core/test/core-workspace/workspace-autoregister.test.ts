import { describe, expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { CoreToolExecutor } from '../../src/tools/effect/ToolExecutor.js';
import { InMemoryFs } from '@kuralle-agents/fs';
import { buildCtx, reloadRunState, setupDurableHarness } from '../core-durable/helpers.js';

describe('test:workspace-autoregister', () => {
  it('registers workspace tool and sets ctx.fs on RunContext', async () => {
    const workspace = new InMemoryFs({ '/kb/faq.md': 'FAQ content' });
    const agent = defineAgent({
      id: 'kb',
      instructions: 'KB agent',
      workspace,
    });

    const agentTools: Record<string, import('../../src/types/effectTool.js').AnyTool> = {};
    const resolved = (await import('../../src/runtime/resolveAgentWorkspace.js')).resolveAgentWorkspace(
      agent.workspace,
    );
    if (resolved) {
      const { createFsTool } = await import('../../src/tools/fs/createFsTool.js');
      agentTools.workspace = createFsTool({ fs: resolved.fs, readOnly: resolved.readOnly });
    }

    expect(agentTools.workspace).toBeDefined();
    expect(agentTools.workspace?.name).toBe('workspace');

    const toolExecutor = new CoreToolExecutor({ tools: agentTools });
    const { session, runStore, runState } = await setupDurableHarness();

    const ctx = await buildCtx({
      session,
      runStore,
      runState,
      toolExecutor,
      fs: resolved?.fs,
    });

    expect(ctx.fs).toBe(workspace);
    expect(await ctx.fs!.readdir('/kb')).toEqual(['faq.md']);

    const toolResult = await ctx.tool('workspace', { op: 'cat', path: '/kb/faq.md' });
    expect(toolResult).toMatchObject({
      op: 'cat',
      ok: true,
      content: 'FAQ content',
    });

    const steps = await runStore.getSteps(runState.runId);
    expect(steps.some((s) => s.kind === 'tool' && s.name === 'workspace')).toBe(true);

    const ctx2 = await buildCtx({
      session,
      runStore,
      runState: await reloadRunState(runStore, runState.runId),
      toolExecutor,
      fs: resolved?.fs,
    });
    const replay = await ctx2.tool('workspace', { op: 'cat', path: '/kb/faq.md' });
    expect(replay).toMatchObject({ content: 'FAQ content' });
    const stepsAfter = await runStore.getSteps(runState.runId);
    expect(stepsAfter.filter((s) => s.kind === 'tool' && s.name === 'workspace')).toHaveLength(1);
  });
});
