import {
  TextDriver,
  type DecideNode,
  type ResolvedNode,
  type RunContext,
  type TurnResult,
} from '@kuralle-agents/core';
import { PiModelTurnLoop } from './PiModelTurnLoop.js';
import { PiStructuredRunner } from './PiStructuredRunner.js';
import type { PiDriverConfig } from './types.js';

/**
 * Kuralle channel driver whose speaking model/tool loop is powered by Pi.
 * Kuralle remains the sole owner of flows, policy, durable effects, and output.
 */
export class PiDriver extends TextDriver {
  private readonly fallback?: TextDriver;
  private readonly structuredRunner?: PiStructuredRunner;

  constructor(config: PiDriverConfig) {
    const shared = { toolDefs: config.toolDefs, maxSteps: config.maxSteps };
    super({ ...shared, modelLoop: new PiModelTurnLoop(config) });
    if (config.typedFlows === 'ai-sdk') this.fallback = new TextDriver(shared);
    else this.structuredRunner = new PiStructuredRunner(config);
  }

  override runExtraction(node: ResolvedNode, ctx: RunContext): Promise<TurnResult> {
    return this.fallback?.runExtraction(node, ctx) ?? super.runExtraction(node, ctx);
  }

  override runStructured(node: DecideNode, ctx: RunContext): Promise<unknown> {
    return this.structuredRunner?.run(node, ctx) ?? super.runStructured(node, ctx);
  }
}
