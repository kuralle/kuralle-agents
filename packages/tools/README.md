# @kuralle-agents/tools

Pre-built AI SDK tools for grounded retrieval and answering in Kuralle agents.

## Install

```bash
npm install @kuralle-agents/tools @kuralle-agents/core @kuralle-agents/rag \
  ai@^7 zod@^4.1.8 @ai-sdk/openai@^4
```

## What it does

Three tools: CAG retrieve, CAG answer, and vector similarity retrieval. Each is an AI SDK tool, so wrap it with `wrapAiSdkTool(name, tool)` before you add it to `tools`.

**Key exports:**

- **`createCagTool`** — retrieves relevant chunks from one or more `KnowledgeSource`s.
- **`createCagAnswerTool`** — writes an answer from chunks that `createCagTool` returned.
- **`createVectorRetrievalTool`** — searches with any `Retriever`, with optional metadata filtering.

## Usage

```ts
import { defineAgent, wrapAiSdkTool } from '@kuralle-agents/core';
import { createCagTool, createCagAnswerTool } from '@kuralle-agents/tools';
import { createLLMRetriever, createStaticKnowledgeSource } from '@kuralle-agents/rag';
import { openai } from '@ai-sdk/openai';

const policies = createStaticKnowledgeSource({
  id: 'policies',
  name: 'Store policies',
  content: '# Refund Policy\nRefunds are available within 30 days.',
});

const retrieveTool = createCagTool({
  sources: [policies],
  retriever: createLLMRetriever({ model: openai('gpt-6-luna') }),
  topK: 5,
});
const answerTool = createCagAnswerTool({ generatorModel: openai('gpt-6-luna') });

const agent = defineAgent({
  id: 'support',
  instructions: 'Answer questions using the provided knowledge.',
  model: openai('gpt-6-luna'),
  tools: {
    retrieve: wrapAiSdkTool('retrieve', retrieveTool),
    answer: wrapAiSdkTool('answer', answerTool),
  },
});
```

## Vector retrieval

```ts
import { wrapAiSdkTool } from '@kuralle-agents/core';
import { createVectorRetrievalTool } from '@kuralle-agents/tools';
import { AiSdkEmbedder, InMemoryVectorStore, VectorRetriever } from '@kuralle-agents/rag';
import { openai } from '@ai-sdk/openai';

const vectorStore = new InMemoryVectorStore();
const embedder = new AiSdkEmbedder({ model: openai.embedding('text-embedding-3-small') });

const retriever = new VectorRetriever({ vectorStore, embedder, indexName: 'docs' });

const searchDocs = wrapAiSdkTool(
  'search_docs',
  createVectorRetrievalTool({ retriever, topK: 5 }),
);
```

Add `search_docs: searchDocs` to the agent's `tools`. Index your documents first; see the [`@kuralle-agents/rag`](https://www.npmjs.com/package/@kuralle-agents/rag) README.

## Related

- [`@kuralle-agents/core`](https://www.npmjs.com/package/@kuralle-agents/core) — runtime and agent primitives.
- [`@kuralle-agents/rag`](https://www.npmjs.com/package/@kuralle-agents/rag) — chunkers, retrievers, vector stores.
