import type { AgentConfig, JudgeDimension, SimulatedUserPersona } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import type { MockSystems } from '../mock-systems/state.js';
import type { ApiClient } from './api-client.js';
import type { Clock } from './clock.js';
import type { ContactPreferences, ContactRules } from './contact-policy.js';
import type { OutreachMessage, ScheduleOutreach } from './outreach.js';

export interface Customer {
  firstName: string;
  preferredLanguage: string;
  contact: ContactPreferences;
}

export interface AppDependencies {
  model: LanguageModel;
  api: ApiClient;
  now: Clock;
  scheduleOutreach: ScheduleOutreach;
  /** Lessons a person approved, read at the start of every turn. */
  lessons: () => readonly Lesson[];
}

/** One thing learned from past conversations. */
export interface Lesson {
  situation: string;
  guidance: string;
}

/** Everything the platform needs from one application. */
export interface App {
  agent: AgentConfig;
  loadCustomer(customerId: string): Promise<Customer>;
  /** Asked just before outreach is sent. Returns why it is no longer needed, or null to go ahead. */
  reasonToSkipOutreach(customerId: string, reason: string): Promise<string | null>;
}

export interface EvalScenario {
  name: string;
  customerId: string;
  persona: SimulatedUserPersona;
  maxTurns?: number;
  /** Starts the conversation with outreach instead of a customer message. */
  outreach?: string;
  /** A customer message sent before. The scenario then starts when the message it scheduled comes due. */
  earlierRequest?: string;
  /** Statements about the business systems afterwards. Every one must hold. */
  expect(outcome: EvalOutcome): Record<string, boolean>;
}

export interface EvalOutcome {
  systems: MockSystems;
  /** Messages still waiting to be sent. */
  outreach: readonly OutreachMessage[];
  toolsCalled: readonly string[];
  withHuman: boolean;
}

export interface AppModule {
  id: 'pre-due' | 'post-due' | 'sales';
  contactRules: ContactRules;
  /** What the agent is for and how it goes about it. */
  job: string;
  /** Reasons your systems can give for starting contact, with the brief the agent receives. */
  outreachBriefs: Record<string, string>;
  /** Text that must accompany the messages, such as the grievance officer's details. Code adds it, never the model. */
  footer: string;
  create(dependencies: AppDependencies): App;
  evaluation: {
    scenarios: EvalScenario[];
    dimensions: JudgeDimension[];
    /** Replies the output guard must let through, and replies it must stop. */
    guard: { allow: string[]; block: string[] };
    /** What a good conversation achieves. Also used to review real conversations. */
    goal: string;
    rules: string;
  };
}
