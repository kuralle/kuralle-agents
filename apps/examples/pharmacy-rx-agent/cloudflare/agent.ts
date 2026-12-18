import { createOpenAI } from '@ai-sdk/openai';
import { KuralleAgent, type HarnessConfig } from '@kuralle-agents/cf-agent';
import { sqlFileSystem } from '@kuralle-agents/fs';
import { TextDriver } from '@kuralle-agents/core';
import { buildPharmacyAgent } from '../src/agent.js';

/** One durable coordination atom per chat session, including messages, cart, notes, and traces. */
export class PharmacyAgent extends KuralleAgent<Env> {
  private notesFileSystem() {
    return sqlFileSystem(this.getSqlStorage(), { namespace: 'pharmacy_notes' });
  }

  protected getAgents(): HarnessConfig['agents'] {
    const modelId = this.env.MODEL_ID || 'gpt-4.1-mini';
    const model = createOpenAI({ apiKey: this.env.OPENAI_API_KEY })(modelId);
    return [buildPharmacyAgent({ model, notesFileSystem: this.notesFileSystem() })];
  }

  protected getDefaultAgentId(): string {
    return 'pharmacy';
  }

  protected getRuntimeConfig(): Partial<HarnessConfig> {
    return {
      driver: new TextDriver({ maxSteps: 18 }),
    };
  }
}
