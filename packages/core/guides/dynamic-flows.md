# Dynamic Flows

Author, validate, and hot-register JSON FlowDefinitions on a live server — versioned, Policy-gated, and durable across parked runs.

A **FlowDefinition** is the JSON dialect of a [flow](./flows.md): the same four node kinds (`reply`, `collect`, `action`, `decide`), without closures. It rehydrates into a normal `Flow` and runs through the existing interpreter. Code-authored flows keep closures and stay live-only; JSON-authored flows are storable, hot-registerable, and versioned.

Use this when a procedure must change without a redeploy — an agent or operator POSTs a definition to a live server, and the next turn can enter it.

```bash
npm install @kuralle-agents/core @kuralle-agents/hono-server
```

## The four node kinds

| Kind | What it does | Declarative form |
|---|---|---|
| `reply` | Speaks, then transitions | `response: { template }` (verbatim) **or** `generate: true` (model); `next` or `routes` |
| `collect` | Fills a JSON Schema from the user | `schema`, optional `ask` / `assign` / `required`, then `next` |
| `action` | Runs a named tool | `tool`, optional `args` mapping, `bind`, `approval`; then `next` / `routes` |
| `decide` | Branches on structured data | `routes` (`when` + `to`) and `otherwise`; `confirmGate` stays declarative |

Transitions are by **node id only**: `{ goto }`, `{ handoff }`, `{ escalate }`, `{ end }`, or `'stay'`. Inline node objects are not part of this dialect — they already break resume for parked runs.

## Authoring and validating

Validate **before** save. `validateFlowDefinition` collects every issue (it does not throw); each issue can carry a `repair` action the author can apply in one turn.

```typescript
import {
  flowDefinitionSchema,
  validateFlowDefinition,
  type FlowDefinition,
} from '@kuralle-agents/core';

const parsed = flowDefinitionSchema.safeParse(input);
if (!parsed.success) throw parsed.error;

const issues = validateFlowDefinition(parsed.data);
if (issues.length > 0) {
  // { code, path, message, repair? } — codes like missing-start, duplicate-node-id
}
```

`flowDefinitionSchema` lives in **core**. Server packages import it; they do not copy the Zod union. Strict at save, lenient at boot: a bad POST never reaches storage; one corrupt stored row cannot sink startup.

A `FlowDefinition` becomes a runnable `Flow` through `rehydrateFlow(definition, { tools })` — the reverse, `toStorableFlow(flow)`, recovers the definition a rehydrated flow was built from. A definition can also declare post-run `gates` (predicate or judge checks over the run record) — see [verification gates](./flow-execution.md#post-run-verification-gates).

## Register programmatically

The HTTP router below is a thin wrapper over three `Runtime` methods you can call directly:

```typescript
import { createRuntime, MemoryFlowDefinitionsStore } from '@kuralle-agents/core';

const store = new MemoryFlowDefinitionsStore();
const runtime = createRuntime({
  agents: [support],
  defaultAgentId: 'support',
  flowDefinitionsStore: store,
});

await runtime.addDynamicFlows([definition], { agentId: 'support' }); // validate + persist + register
await runtime.removeDynamicFlow('refund', { agentId: 'support' });   // live catalog only; store row stays active
await runtime.loadDynamicFlows({ agentId: 'support' });              // boot: load every active version
```

`addDynamicFlows` registers a bundle atomically — dependencies first, root last — and rejects a reused name unless `replace: true`. `removeDynamicFlow` drops the flow from the live catalog without touching the store, so the next `loadDynamicFlows` (including boot) reloads it unless you archive the name first. `loadDynamicFlows` skips and logs corrupt rows per row — one bad definition cannot sink boot.

`FlowDefinitionsStore` is versioned and insert-only, with four backends: `MemoryFlowDefinitionsStore` (core), `PostgresFlowDefinitionsStore` (`@kuralle-agents/postgres-store`), `RedisFlowDefinitionsStore` (`@kuralle-agents/redis-store`), and `SqlFlowDefinitionsStore` on Durable Object SQLite (`@kuralle-agents/cf-agent`). Set it once as `flowDefinitionsStore` on the harness config, or pass `store` per call.

## POST to a live server

Mount the stored-flows router next to the chat router:

```typescript
import { Hono } from 'hono';
import { createKuralleChatRouter, createStoredFlowsRouter } from '@kuralle-agents/hono-server';
import { MemoryFlowDefinitionsStore } from '@kuralle-agents/core';

const store = new MemoryFlowDefinitionsStore();
const app = new Hono();
app.route('/', createKuralleChatRouter({ runtime }));
app.route('/', createStoredFlowsRouter({
  runtime,
  store,
  agentId: 'support',
  // storedFlowsPolicy: myPolicy,  // required in production — see below
}));
```

| Method | Path | Policy permission |
|---|---|---|
| `GET` | `/api/stored/flows` | `stored-flows:read` |
| `GET` | `/api/stored/flows/:name` | `stored-flows:read` |
| `POST` | `/api/stored/flows` | `stored-flows:write` |
| `DELETE` | `/api/stored/flows/:name` | `stored-flows:write` |

`GET /api/stored/flows` accepts `?status&name&authorId` as **list filters**. `authorId` is metadata, never authorization, and only matches versions created with `store.createVersion(def, { authorId })`.

`POST` body:

```json
{
  "definition": { "name": "refund", "description": "…", "start": "say", "nodes": [ /* … */ ] },
  "dependencies": [ /* nested flows, if any */ ],
  "replace": false,
  "authorId": "alice"
}
```

The server flattens `[...dependencies, definition]` and makes **one** `runtime.addDynamicFlows` call — dependencies first, root last. Failures return:

| Failure | Status |
|---|---|
| The flow cannot be registered: graph issues, an unregistered tool or agent, or flows that open each other in a circle | **422** with the `FlowValidationIssue[]` array, repair actions included. Issues in a dependency have a `dependencies.N.` path |
| The body fails the schema | **400** with `details` |
| The name exists and `replace` is not `true` | **409** |

The 422 array is the LLM-author feedback loop; do not wrap it.

A valid POST is immediately enterable on the ordinary chat path (`enter_flow` / the next user turn). Cloudflare Durable Objects expose the same four routes on the DO; a successful write bumps the thread pin-key cache so the next turn re-binds and loads the new active version.

## Versioning and archive

Publishing is two steps inside `addDynamicFlows`: `createVersion` inserts an immutable row (status starts `superseded`; digest is server-computed) and `setActive` flips the pointer. A second POST of the same name is rejected unless `replace: true`.

| Status | Meaning |
|---|---|
| `active` | Served by the live catalog; in the default `GET` list |
| `superseded` | A previous version; also in the default `GET` list and readable by `versionId` |
| `archived` | `DELETE /api/stored/flows/:name` — hidden from the default list, `getActive` returns null |

`DELETE` archives every version of that name **and** unregisters it from the live catalog. It is idempotent: deleting an unknown name is still 200. `authorId` on `POST` reaches `Policy.decide` as an argument and is not stored.

## Durability: parked runs pin their digest

A stored version's `definition` and `digest` never change — `setActive` and `archive` update status only. When a run **enters** a flow, it pins that version's digest.

Replacing the active version changes the live graph at once. A run parked on the old version does not resume on the old graph: its next turn fails closed with `FlowDriftError`. Let parked runs finish before you replace a flow, or publish the new graph under a new name. Old versions stay in the store for audit.

The same applies to a code flow redefined in place. `FlowDriftError` carries `recovery: ['restart', 'abandon']`; nothing silently executes a different graph.

See [Durable Execution](./durable-execution.md) for the effect journal and durable flow runs (`kind: 'flow'`, resume by `runId`, the crash sweeper), and [Flow Execution Model](./flow-execution.md) for how a flow pauses on `'stay'` and resumes at the same node.

## Policy permissions

The gate is `Policy.decide({ toolName, args })` — the same primitive as tool calls, not a second auth system.

- `stored-flows:read` — both GET routes
- `stored-flows:write` — POST and DELETE

Deny → **403**, and the store and live catalog are unchanged. `ask` has no human-in-the-loop path on this HTTP surface and is treated as deny.

> **Default-allow matches the authless dev router**
>
> `createStoredFlowsRouter` (and the cf-agent DO routes) **default-allow** when `storedFlowsPolicy` / `getStoredFlowsPolicy()` is omitted. The hono-server chat router ships without authentication — it is a local/dev host. A missing stored-flows policy matches that posture so one process can serve chat and catalog management without inventing a second auth system.
>
> Production hosts must pass a `Policy`. `authorId` in the query or body is **never** a grant: a client cannot become allowed by naming `authorId: "admin"`. The Policy decision is the only gate.

Pass the same `Policy` instance you use for tools if you want one function to cover both — branch on `toolName === 'stored-flows:write'`. Or pass a dedicated policy. Do not reuse a deny-unknown-tools policy by accident; these permission names are not registered tools.

On Cloudflare, override `getStoredFlowsPolicy()` on `KuralleAgent`. A successful write calls `onStoredFlowsMutated()`; `KuralleThreadAgent` bumps its bound-revision cache generation so threads pick up the new active version on their next bind.

Execution of a registered flow still uses the ordinary turn-level tool Policy. Catalog permission and tool permission are separate layers.

## Let an agent author flows

`createFlowBuilderAgent` builds an agent whose job is writing FlowDefinitions for a *target* surface. It composes `FLOW_BUILDER_AUTHORING_PLAYBOOK` — the full authoring contract, node kinds, predicate DSL, and issue-code repair table — into the instructions, and wires four tools (`FLOW_BUILDER_TOOL_NAMES`):

| Tool | Purpose |
|---|---|
| `list_available_tools` | The target surface's tool catalog — an action node may only name these |
| `list_available_flows` | Flows already registered — nested flow ids must come from here |
| `list_available_agents` | Handoff targets a transition may name |
| `save_flow` | Validate and register the drafted definition on the target runtime |

```typescript
import { createFlowBuilderAgent, type FlowBuilderHost } from '@kuralle-agents/core';

const host: FlowBuilderHost = {
  targetAgentId: 'support',
  getRuntime: () => runtime,
  tools: () => support.tools ?? {},
};

const builder = createFlowBuilderAgent({
  id: 'flow-builder',
  model,
  surfaceInstructions: 'You author flows for the support agent. Discover catalogs first.',
  host,
});
```

The catalogs ground the author in what actually exists; for graph issues, `save_flow` returns the same `FlowValidationIssue[]` (with repair actions) as the HTTP 422 path, so a wrong draft is a one-turn fix.

An authoring definition may write route conditions in natural language — `when: { nl: 'the customer is eligible' }`. Pass it to `runtime.addDynamicFlows` directly, which **compiles NL predicates to the structural DSL**, keeps the original text as `whenSource`, and records compiler provenance (model, compiler version) on the stored version. A condition that will not compile fails validation as `nl-predicate-compile-failed`; nothing interprets natural language at run time. `save_flow` and `POST /api/stored/flows` reject `{ nl }`.

## Other ways a definition arrives

The stored-flows catalog is the *live* supply mode. Two more are static:

- **Agent Plugins** — a plugin's `flows/*.flow.json` files are validated by `loadAgentPlugin` and returned on `plugin.flows` for the host to register. See [Agent Plugins](./plugins.md#flows-are-a-host-extension).
- **File-authored agents** — `flows/*.flow.json` in the agent folder is validated strictly by `kuralle build` and embedded in the immutable artifact. See [File-authored Agents](./file-authored-agents.md).

Runnable examples live in `packages/core/examples/flows/`: `rehydrate-definition.ts` (JSON → running flow), `dynamic-registration.ts` (register on a live runtime, then enter), and `flow-builder.ts` (an agent drafts, saves, and a user runs the result).
