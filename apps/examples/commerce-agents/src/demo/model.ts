// Model selection for the demos. Anthropic is preferred when a key is present (the blueprint's
// own models); otherwise OpenAI, then Google, then xAI, so the demo runs on whichever key the
// repository already holds. Every id is a provider-native id passed through a configured
// provider instance: a bare string would route through the Vercel AI Gateway.

import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createXai } from '@ai-sdk/xai';
import type { LanguageModel } from 'ai';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '../..');
loadEnv({ path: resolve(appRoot, '.env'), quiet: true });
loadEnv({ path: resolve(appRoot, '../../..', '.env'), quiet: true });

export interface DemoModels {
  provider: 'anthropic' | 'openai' | 'google' | 'xai';
  shopping: LanguageModel;
  merchant: LanguageModel;
  memory: LanguageModel;
  analysis: LanguageModel;
  ids: { shopping: string; merchant: string; memory: string; analysis: string };
}

type Provider = DemoModels['provider'];

const DEFAULT_IDS: Record<Provider, { shopping: string; merchant: string; memory: string }> = {
  anthropic: { shopping: 'claude-sonnet-5', merchant: 'claude-opus-5', memory: 'claude-haiku-4-5-20251001' },
  openai: { shopping: 'gpt-4.1-mini', merchant: 'gpt-4.1-mini', memory: 'gpt-4.1-mini' },
  google: { shopping: 'gemini-2.0-flash', merchant: 'gemini-2.0-flash', memory: 'gemini-2.0-flash' },
  xai: { shopping: 'grok-2-1212', merchant: 'grok-2-1212', memory: 'grok-2-1212' },
};

function detectProvider(): Provider {
  const forced = process.env.COMMERCE_PROVIDER?.trim() as Provider | undefined;
  if (forced) return forced;
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.GOOGLE_GENERATIVE_AI_API_KEY) return 'google';
  if (process.env.XAI_API_KEY) return 'xai';
  throw new Error('No model provider key found. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or XAI_API_KEY.');
}

export function resolveDemoModels(): DemoModels {
  const provider = detectProvider();
  const factory: (id: string) => LanguageModel = (() => {
    switch (provider) {
      case 'anthropic':
        return createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
      case 'openai':
        return createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
      case 'google':
        return createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY });
      case 'xai':
        return createXai({ apiKey: process.env.XAI_API_KEY });
    }
  })();
  const defaults = DEFAULT_IDS[provider];
  const ids = {
    shopping: process.env.COMMERCE_SHOPPING_MODEL?.trim() || defaults.shopping,
    merchant: process.env.COMMERCE_MERCHANT_MODEL?.trim() || defaults.merchant,
    memory: process.env.COMMERCE_MEMORY_MODEL?.trim() || defaults.memory,
    analysis: process.env.COMMERCE_ANALYSIS_MODEL?.trim() || process.env.COMMERCE_MERCHANT_MODEL?.trim() || defaults.merchant,
  };
  return {
    provider,
    ids,
    shopping: factory(ids.shopping),
    merchant: factory(ids.merchant),
    memory: factory(ids.memory),
    analysis: factory(ids.analysis),
  };
}
