import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  BM25Index,
  Fts5KeywordIndex,
  FusionRetriever,
  InMemoryVectorStore,
  type Embedder,
  type KeywordIndex,
} from '../src/index.js';
import type { SqlExecutor } from '../src/sql.js';

const sqlite = (db: Database): SqlExecutor =>
  ((strings: TemplateStringsArray, ...values: unknown[]) =>
    db.query(strings.join('?')).all(...(values as never[]))) as SqlExecutor;

const NEAR = [1, 0];
const FAR = [0, 1];
const embedder: Embedder = {
  embed: async () => NEAR,
  embedMany: async (texts) => texts.map(() => NEAR),
};

const DOCS = [
  { id: 'near-1', text: 'Opening hours are nine to five.', vector: NEAR, tenant: 'a' },
  { id: 'near-2', text: 'We ship worldwide.', vector: NEAR, tenant: 'a' },
  { id: 'near-3', text: 'Gift cards never expire.', vector: NEAR, tenant: 'a' },
  { id: 'exact', text: 'Error E-4471 means the fuse is blown.', vector: FAR, tenant: 'b' },
];

/** "exact" matches the query's words but is too far away for the vector side to return. */
async function retriever(keywordIndex: KeywordIndex) {
  const vectorStore = new InMemoryVectorStore();
  await vectorStore.createIndex({ indexName: 'kb', dimension: 2 });
  await vectorStore.upsert('kb', DOCS.map(({ id, text, vector, tenant }) => ({
    id, vector, document: text, metadata: { tenant },
  })));
  keywordIndex.add(DOCS);
  return new FusionRetriever({
    keywordIndex, vectorStore, embedder, indexName: 'kb', bm25Weight: 0.9, fetchK: 2,
  });
}

describe.each([
  ['BM25Index', () => new BM25Index()],
  ['Fts5KeywordIndex', () => new Fts5KeywordIndex({ sql: sqlite(new Database(':memory:')) })],
] as const)('FusionRetriever over %s', (_name, createIndex) => {
  it('returns the text of a result only the keyword side found', async () => {
    const results = await (await retriever(createIndex())).retrieve('what is E-4471', { topK: 1 });
    expect(results).toMatchObject([
      { id: 'exact', text: 'Error E-4471 means the fuse is blown.' },
    ]);
  });

  it('never returns a result that the filter did not check', async () => {
    const results = await (await retriever(createIndex())).retrieve('what is E-4471', {
      topK: 4, filter: { tenant: 'a' },
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.map((r) => r.id)).not.toContain('exact');
  });
});

it('leaves out a keyword result that has no text', async () => {
  const bm25 = new BM25Index();
  const withoutText: KeywordIndex = {
    get size() { return bm25.size; },
    add: (docs) => bm25.add(docs),
    remove: (id) => bm25.remove(id),
    clear: () => bm25.clear(),
    search: (query, topK) => bm25.search(query, topK).map(({ id, score }) => ({ id, score })),
  };
  const results = await (await retriever(withoutText)).retrieve('what is E-4471', { topK: 4 });
  expect(results.every((r) => r.text)).toBe(true);
});
