import type { KnowledgeProviderConfig, KnowledgeRetrievalResult } from '@kuralle-agents/core';
import type { SupportTemplateConfig } from './config';

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1);
}

/**
 * Zero-service lexical BM25 retrieval for the swap-in corpus. Works unchanged
 * in Node and Cloudflare Workers without any external RAG dependency.
 */
export function createSupportKnowledge(config: SupportTemplateConfig): KnowledgeProviderConfig {
  const docs = config.knowledge.map((article) => {
    const tokens = tokenize(`${article.title}\n${article.tags.join(' ')}\n${article.body}`);
    const freq = new Map<string, number>();
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
    return { article, freq, len: tokens.length };
  });
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const d of docs) {
    for (const t of d.freq.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }

  return {
    retriever: {
      async retrieve(query, options) {
        const qTokens = tokenize(query);
        const topK = options?.topK ?? 4;
        const k1 = 1.5;
        const b = 0.75;
        const scored: KnowledgeRetrievalResult[] = [];
        for (const doc of docs) {
          let score = 0;
          for (const t of qTokens) {
            const tf = doc.freq.get(t) ?? 0;
            if (tf === 0) continue;
            const n = df.get(t) ?? 0;
            const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
            score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.len) / Math.max(1, avgLen))));
          }
          if (score > 0) {
            const { article } = doc;
            scored.push({
              id: article.id,
              sourceId: article.id,
              text: `${article.title}\n\n${article.body}`,
              score,
              relevanceScore: score,
              metadata: {
                title: article.title,
                ...(article.url ? { url: article.url } : {}),
                ...(article.lastModified ? { lastModified: article.lastModified } : {}),
                tags: article.tags,
              },
            });
          }
        }
        return scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
      },
    },
    defaults: {
      topK: 4,
      maxOutputTokens: 1_200,
      includeEmbeddings: false,
    },
    renderCitations: 'footnotes',
  };
}
