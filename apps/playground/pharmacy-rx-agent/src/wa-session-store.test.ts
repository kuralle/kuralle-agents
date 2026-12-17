import { Database } from 'bun:sqlite';
import { runSessionStoreCasContract, runSessionStoreContract } from '@kuralle-agents/core/session/testing';
import { SqlSessionStore } from './wa-session-store.js';

function createStore() {
  const db = new Database(':memory:');
  return new SqlSessionStore({
    exec(query, ...bindings) {
      const rows = db.query<Record<string, unknown>, string[]>(query).all(...bindings as string[]);
      return { toArray: () => rows };
    },
  });
}

runSessionStoreContract(createStore);
runSessionStoreCasContract(createStore);
