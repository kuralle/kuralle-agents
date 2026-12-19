# @kuralle-agents/fs

Portable filesystem primitive for Kuralle agents — zero `node:*` imports, runs on Node and Cloudflare Workers.

Design re-authored from the [Cloudflare Agents SDK](https://github.com/cloudflare/agents) `shell` filesystem layer (interface shape and Workers portability).

## Install

```bash
npm install @kuralle-agents/fs @kuralle-agents/core
```

## Quick start

```ts
import { defineAgent, createRuntime } from '@kuralle-agents/core';
import { InMemoryFs } from '@kuralle-agents/fs';

const workspace = new InMemoryFs({
  '/kb/faq.md': '# FAQ\n\nHow do I reset my password?',
});

const agent = defineAgent({
  id: 'support',
  model,
  instructions: 'Answer from the knowledge base using the workspace tool.',
  workspace, // auto-registers durable `workspace` tool
});

const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });
```

## Workspace tool

`createFsTool({ fs, readOnly?, timeoutMs? })` exposes one durable effect tool named `workspace` with ops:

| Op | Purpose |
|----|---------|
| `ls` | List directory entries |
| `cat` / `read` | Read file contents |
| `grep` | Regex search across files |
| `find` | Glob match under a root |
| `write` | Write file (throws `EROFS` when `readOnly`) |
| `edit` | Find/replace within a file |
| `stat` / `mkdir` / `mv` / `rm` | Inspect, create, move, and delete paths (changes throw `EROFS` when `readOnly`) |

Tools return structured data (`{ op, ok,... }`), not conversational text.

## Out-of-band access

When `AgentConfig.workspace` is set, the same `FileSystem` instance is available on `RunContext.fs` and `ActionContext.fs` for flow `action` nodes — useful for staging files the model should not see in the transcript.

## Composite mounts

`CompositeFileSystem` federates multiple backends behind one `FileSystem` — longest path-prefix wins, `readdir('/')` lists mount roots, and `cp`/`mv` work across mounts:

```ts
import { CompositeFileSystem, InMemoryFs } from '@kuralle-agents/fs';

const workspace = new CompositeFileSystem({
  mounts: {
    '/docs': new InMemoryFs({ '/handbook.md': '# Handbook' }),
    '/scratch': new InMemoryFs(),
  },
});

const agent = defineAgent({
  id: 'support',
  model,
  instructions: 'Read bundled docs from /docs; draft notes under /scratch.',
  workspace: { fs: workspace, readOnly: false, modelWritable: true },
});
```

The runtime always registers the `workspace` tool. The model's copy is read-only unless you set `modelWritable: true`; `readOnly: false` alone lets only flow actions and other executor code write.

Mark a mount read-only with a `readOnly: true` property on the backend instance (e.g. `KnowledgeFs`). `CompositeFileSystem.readOnly` is `true` only when every mount is read-only.

The `workspace` tool caps its output (read ≤2000 lines / 50KB with `offset`/`limit`, grep ≤200 hits, lines ≤500 chars) and marks truncation with `truncated: true`. `edit` throws on an ambiguous match — pass `replaceAll: true` for multi-match replaces.

## Skills (SKILL.md folders on the filesystem)

Skills live on any `FileSystem` as `SKILL.md` folders following the [agentskills.io](https://agentskills.io) spec. `fsSkillStore` discovers them and implements the core `SkillStoreLike`, so it drops straight into `AgentConfig.skills` — progressive disclosure (metadata in the prompt, body + `references/` loaded on demand) is handled by the runtime.

```ts
import { defineAgent, fsSkillStore } from '@kuralle-agents/core';
import { InMemoryFs } from '@kuralle-agents/fs';

const fs = new InMemoryFs({
  '/.agents/skills/refunds/SKILL.md': '---\nname: refunds\ndescription: Handle refunds.\n---\n\n# Refunds\n...',
  '/.agents/skills/refunds/references/policy.md': '# Policy\n30-day window.',
});

const agent = defineAgent({
  id: 'support',
  model,
  instructions: 'Load a skill when it fits the task.',
  workspace: fs,
  skills: fsSkillStore(fs), // gives the agent load_skill + read_skill_resource
});
```

`defineSkill({ name, description, instructions, resources })` from `@kuralle-agents/core` builds an inline skill without a filesystem.

Pass ordered roots to layer shared and project skills. Later roots win when two `SKILL.md` files
declare the same `name`, and the winning root owns both the body and its resources:

```ts
skills: fsSkillStore(fs, ['/skills/shared', '/skills/project'])
```

## Persistent workspaces (`SqlFileSystem`, platform-chosen)

`InMemoryFs` is ephemeral. For a workspace that survives restarts — so agent files, skills, and the durable tool journal agree across process boundaries — use `SqlFileSystem`, a drop-in `FileSystem` over any SQL handle (+ optional blob store for large files). Pick the backend your platform gives you:

```ts
// Cloudflare (Durable Object SQLite or D1) — Workers-clean, no adapter
import { sqlFileSystem, r2BlobStore } from '@kuralle-agents/fs';
const fs = sqlFileSystem(this.ctx.storage.sql, { blobs: r2BlobStore(env.BUCKET) });
// or:  sqlFileSystem(env.DB)   // D1

// Node/Bun virtual workspace persisted in the built-in sync SQLite driver
// (node:sqlite on Node >= 22.5, bun:sqlite on Bun) — same db file either way
import { nodeSqlFileSystem } from '@kuralle-agents/fs/node';
const fs = nodeSqlFileSystem('/data/agent.db');

// Node directory exposed as confined virtual paths; files remain ordinary files
import { nodeFileSystem } from '@kuralle-agents/fs/node/fs';
const localMarkdown = nodeFileSystem('/data/content-workspace');

// Custom driver / anything else — wrap the SQLite handle in a 3-line SqlBackend
import { sqlFileSystem, type SqlBackend } from '@kuralle-agents/fs';
import { Database } from 'bun:sqlite';
const db = new Database('/data/agent.db');
const backend: SqlBackend = { query: (s,...p) => db.query(s).all(...p) as never, run: (s,...p) => { db.query(s).run(...p); } };
const fs = sqlFileSystem(backend);

// Serverless / edge (Vercel) — hosted SQLite (Turso / libSQL) over a
// zero-dependency fetch-only backend: no @libsql/client, no native binary, no
// bundler banner. Optional — nothing here requires Turso; on-disk SQLite above
// is equally first-class.
import { sqlFileSystem, libsqlHttpBackend } from '@kuralle-agents/fs';
const fs2 = sqlFileSystem(libsqlHttpBackend({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN }));

// then, exactly as with InMemoryFs:
const agent = defineAgent({ id: 'a', model, workspace: fs, skills: fsSkillStore(fs) });
```

`SqlFileSystem` is a proven drop-in for `InMemoryFs` (same behavior + error codes, verified by a shared conformance suite) and is verified on real Cloudflare workerd over a Durable Object's `ctx.storage.sql`. Large files (≥ `inlineThreshold`, default 1.5MB) spill to the `BlobStore` (R2); everything else stores inline. See `examples/persistent-workspace.ts`.

**No storage is enforced or bundled by default.** A workspace is opt-in (agents have none unless you set `workspace`), and the backend is entirely yours: in-memory, on-disk SQLite, DO SQLite, D1, hosted libSQL, or any object satisfying the two-method `SqlBackend`. Turso is one option, not a requirement — `@kuralle-agents/fs` has **no** `@libsql/client` dependency (the fetch-only `libsqlHttpBackend` needs only `fetch`).

## Open Knowledge Format (OKF)

An [OKF v0.1](https://github.com/GoogleCloudPlatform/knowledge-catalog/tree/main/okf) bundle is *just markdown + YAML frontmatter + files* — knowledge concepts (tables, metrics, runbooks) that cross-link into a graph. Because it's a directory of files, a kuralle `workspace` **is** an OKF consumption agent with no adapter: the agent navigates `index.md` → concept → bundle-relative links via `ls`/`read`/`grep`.

```ts
import { defineAgent } from '@kuralle-agents/core';
import { listOkfConcepts, okfBundleToFs } from '@kuralle-agents/fs';

const fs = okfBundleToFs({
  '/index.md': '# Sales\n* [Orders](/tables/orders.md)',
  '/tables/orders.md': '---\ntype: BigQuery Table\ntitle: Orders\n---\n# Schema\n...',
});
const concepts = await listOkfConcepts(fs); // [{ id, type, title, links,... }]
const agent = defineAgent({ id: 'analyst', model, workspace: fs });
```

`parseOkfConcept`, `listOkfConcepts`, and `okfBundleToFs` implement the permissive OKF consumption model (spec §9): only `type` is required, unknown fields/broken links are tolerated. See `examples/okf-knowledge-agent.ts` (live navigation) and `examples/okf-benchmark.ts` (progressive-disclosure vs whole-dump).

## Shell (`@kuralle-agents/fs/shell`, `/node`, `/cloudflare`)

A workspace can carry a `Shell` alongside its `FileSystem`; the runtime then exposes a durable `bash` tool. Three backends mirror flue's model:

```ts
import { virtualShell } from '@kuralle-agents/fs/shell'; // just-bash over an in-memory fs — Node / CF container
import { nodeShell } from '@kuralle-agents/fs/node';     // real host shell (env-allowlisted, tree-kill)
import { cloudflareShell } from '@kuralle-agents/fs/cloudflare'; // wraps a @cloudflare/sandbox DO stub

const { fs, shell } = virtualShell({ initialFiles: { '/data.txt': 'hi' } });
const agent = defineAgent({ id: 'coder', model, workspace: { fs, shell, readOnly: false } });
```

The `bash` tool is registered into the **executor** surface only — a shell is never auto-exposed to the model; opt in per node or via `agent.tools`. Portability note: `virtualShell` pulls `just-bash` and is **not** on the root export (its `turndown` transitive is not workerd-clean); the root `@kuralle-agents/fs` stays Workers-clean, and the Cloudflare-edge shell is `cloudflareShell` (a Sandbox Durable Object), not `virtualShell`.

`bash` is **non-replayed** (`replay: false`): it always runs fresh. `workspace` calls are journaled and replay like any other tool.

## API

- `FileSystem` — async POSIX-ish interface (types live in `@kuralle-agents/core`, re-exported here)
- `InMemoryFs` — in-memory tree, seed with `new InMemoryFs({ '/path': 'content' })`
- `CompositeFileSystem` — path-routed mount table over multiple `FileSystem` backends
- `createFsTool` — durable, capped, read-only-by-default workspace tool factory
- `SqlFileSystem`, `sqlFileSystem` (DO SQLite / D1 auto-detect), `r2BlobStore`, `nodeSqlFileSystem` (`/node`) — persistent virtual, platform-chosen backends
- `NodeFileSystem`, `nodeFileSystem` (`/node`) — real local files confined to a caller-owned root, including symlink-escape protection
- `packageSkillsDirectory` (`/node`) — bundles a directory of `SKILL.md` folders at build time, so an agent can serve them without a filesystem
- `fsSkillStore`, `defineSkill`, `parseSkillFrontmatter` — SKILL.md skills on a filesystem, from `@kuralle-agents/core`
- `okfBundleToFs`, `listOkfConcepts`, `parseOkfConcept` — Open Knowledge Format (OKF v0.1) bundles
- `virtualShell` / `bashShell` (`/shell`), `nodeShell` (`/node`), `cloudflareShell` (`/cloudflare`) — `Shell` backends
- `path-utils`, `encoding` — portable helpers (no Node built-ins)

## Examples

```bash
bun packages/fs/examples/kb-agent.ts
bun packages/fs/examples/skills-on-fs.ts   # deterministic, no key
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/composite-workspace.ts
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/workspace-skills-shell.ts  # live: model uses bash + a fs skill
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/okf-knowledge-agent.ts     # live: agent navigates an OKF bundle
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/okf-benchmark.ts           # benchmark: progressive vs whole-dump
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/skill-latency-spike.ts     # benchmark: with vs without skills
bun packages/fs/examples/persistent-workspace.ts   # SqlFileSystem: file+skill survive a restart
KURALLE_EXAMPLE_PROVIDER=openai bun packages/fs/examples/persistent-workspace-live.ts  # live: model writes, fresh runtime reads back
```

## License

Apache-2.0
