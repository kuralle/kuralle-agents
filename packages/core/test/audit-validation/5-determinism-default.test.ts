import { describe, expect, it } from 'bun:test';
import type { AgentConfig } from '../../src/types/agentConfig.js';
import { deriveAgentShape } from '../../src/runtime/deriveAgent.js';

describe('F5: agent shape defaults', () => {
  it('instructions-only agent is answering agent without local procedure', () => {
    const agent = { instructions: 'hi' } as unknown as AgentConfig;
    const shape = deriveAgentShape(agent);

    expect(shape.isAnsweringAgent).toBe(true);
    expect(shape.hasLocalProcedure).toBe(false);
    expect(shape.isPureDispatcher).toBe(false);
  });

  it('tools-only agent is answering agent without local procedure', () => {
    const agent = { tools: { x: {} } } as unknown as AgentConfig;
    const shape = deriveAgentShape(agent);

    expect(shape.isAnsweringAgent).toBe(true);
    expect(shape.hasLocalProcedure).toBe(false);
    expect(shape.isPureDispatcher).toBe(false);
  });

  it('procedures-only agent is answering agent with local procedure', () => {
    const agent = { procedures: [{ id: 'p' }] } as unknown as AgentConfig;
    const shape = deriveAgentShape(agent);

    expect(shape.isAnsweringAgent).toBe(true);
    expect(shape.hasLocalProcedure).toBe(true);
    expect(shape.isPureDispatcher).toBe(false);
  });

  it('routes-only agent is pure dispatcher', () => {
    const agent = { routes: [{ when: 'x', agent: 'a' }] } as unknown as AgentConfig;
    const shape = deriveAgentShape(agent);

    expect(shape.isPureDispatcher).toBe(true);
    expect(shape.isAnsweringAgent).toBe(false);
  });
});
