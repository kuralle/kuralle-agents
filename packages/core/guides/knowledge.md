# Knowledge & Retrieval

Answer from your own documents by connecting a retriever to the runtime, and choose whether Kuralle or the model starts each search.

Kuralle adds your documents to an agent's answers through a **retriever**: an object with one `retrieve` method that you supply. Kuralle does not include a vector store or an ingestion pipeline. Use the search system you already have, such as Postgres full-text search, pgvector, Cloudflare Vectorize, or a search API.

## Pick an approach

| Your documents | Use |
|---|---|
| Fit in the prompt and rarely change | [`compiled` knowledge](#add-fixed-text-to-every-prompt) |
| Too many for the prompt, and the agent should search by meaning or keyword | A [retriever](#connect-a-retriever) |
| Files the agent should browse and read | A [workspace](./workspace.md) |
| Instructions for how to do a task | [Skills](./skills.md) |

## Connect a retriever

**Before you start:** you need documents in a system you can query. This example uses a Postgres table named `articles` with `id`, `title`, `body`, and a `search` column of type `tsvector`.

1. Write the retriever. Return the best matches first.

   ```typescript
   import { Pool } from 'pg';
   import type { KnowledgeRetrieverAdapter } from '@kuralle-agents/core';

   const pool = new Pool({ connectionString: process.env.DATABASE_URL });

   export const articles: KnowledgeRetrieverAdapter = {
     async retrieve(query, options) {
       const { rows } = await pool.query(
         `SELECT id, title, body,
                 ts_rank(search, websearch_to_tsquery('simple', $1)) AS score
            FROM articles
           WHERE search @@ websearch_to_tsquery('simple', $1)
           ORDER BY score DESC
           LIMIT $2`,
         [query, options?.topK ?? 5],
       );
       return rows.map((row) => ({
         id: row.id,
         sourceId: row.id,
         text: `${row.title}\n\n${row.body}`,
         score: Number(row.score),
         metadata: { title: row.title },
       }));
     },
   };
   ```

2. Pass it to the runtime, and turn on `knowledge` for each agent that should use it.

   ```typescript
   import { openai } from '@ai-sdk/openai';
   import { createRuntime, defineAgent } from '@kuralle-agents/core';

   const support = defineAgent({
     id: 'support',
     instructions: 'Answer from the retrieved articles. If they do not cover the question, say so.',
     model: openai('gpt-6-luna'),
     knowledge: { autoRetrieve: true },
   });

   const runtime = createRuntime({
     agents: [support],
     defaultAgentId: 'support',
     knowledge: { retriever: articles, defaults: { topK: 4, maxOutputTokens: 1200 } },
   });
   ```

3. Check it. Ask a question that only your documents can answer, and look for a `knowledge-search` event with `resultCount` above 0 in `handle.events`.

The [customer support example](https://github.com/kuralle/kuralle-agents/tree/main/apps/examples/customer-support-agent) contains a keyword retriever with no external service. It runs on Node.js and Cloudflare Workers.

## Choose who starts the search

| `knowledge.autoRetrieve` | Behavior | Use it when |
|---|---|---|
| `true` (default) | Kuralle searches with the user's latest message before each answer and adds the results to the prompt | Every answer must be based on your documents |
| `false` | The model gets a `knowledge_search` tool and writes its own queries | Only some messages need a search, or the user's wording is a poor query |

An agent without `knowledge` never searches.

> **Caution**
>
> Retrieval puts the right text in front of the model. It does not force the model to use it. To check answers against their sources, add `createGroundingValidator` from `@kuralle-agents/core` to the agent's `validate` list.

## Limit an agent to part of the knowledge

An agent can narrow the runtime's settings, never widen them:

```typescript
knowledge: { topK: 2, filter: { department: 'billing' } }
```

`filter` is passed to your retriever as `options.filter`. Your retriever must apply it.

> **Caution**
>
> For access control between customers or tenants, do not rely on `filter`. Build the retriever with the tenant's id, or enforce access in the database.

## Add fixed text to every prompt

Set `compiled` for text that every answer needs. Kuralle adds it to the prompt without a search:

```typescript
knowledge: { compiled: 'Opening hours: 09:00–18:00, Monday to Saturday.' }
```

## Runtime options

Set these on `createRuntime({ knowledge })`:

| Option | Default | Description |
|---|---|---|
| `retriever` | None | Your search. |
| `compiled` | None | Text added to every prompt. |
| `defaults.topK` | `5` | Most results per search. |
| `defaults.maxOutputTokens` | `2000` | Most tokens of retrieved text in the prompt. |
| `qualityCheck` | Off | Scores results. When the top score is low and you supply `reformulate`, Kuralle rewrites the query and searches again. |

## Related

- [Agents](./agents.md#knowledge--who-invokes-retrieval) — the `knowledge` field on an agent.
- [Observability](./observability.md) — check what a turn retrieved.
