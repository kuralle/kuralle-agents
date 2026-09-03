# Standdown — 2026-08-25

## Shipped

- Fixed and closed GitHub issues #18–#22 as eight one-commit work items, all gates green, all pushed:
  - `780d533` packageSkillsDirectory throws on a single-skill-folder target (#18) — guard + sabotage-verified test + skills guide fix.
  - `6634eac` nodeSqlFileSystem runs under Bun via a createRequire driver branch (#19) — first test for the module; both-runtime dist round-trips proven.
  - `90c4868` kuralle-tui --help prints usage + Bun ≥ 1.3 notice before the renderer (#19) — CLI_USAGE_FLAGS single source; cli-chat guide gains the four undocumented flags.
  - `a2f6add` CLI loader wires the runtime-vs-CLI event log; send registered on the program (#22/#19) — the empty `"waiting"` view was a real bug (turn streamed to nowhere); five dead hosted flags and orphaned messageFrom deleted; live proof on xai.
  - `14a4b8c` pure dispatcher falls back to the first declared route on classifier misfire (#20) — full lane; pi/glm review v1 FAILED with a real AbortError-swallow blocker, fixed, re-review passed; full core suite 1463/1463.
  - `ee89139` stale `kuralle chat` recipes swept; send flag table added; pi-driver-stress migrated to per-prompt send with piped --resume (#19).
  - `5c63371` routing guide documents sticky handoffs + classifier fallback; triage example now routes-on-every-specialist (#21).
  - `dabc567` Release 0.25.0 — 30 lockstep bumps, CHANGELOG 0.25.0 entry, orphaned "Unreleased" section retitled to 0.24.0, 30 per-package changelogs now point at the root changelog, CONTRIBUTING 24→30.
- Published all 30 packages at 0.25.0 to npm (`pnpm changeset:publish`, registry spot-checked); pushed `main` and tag `v0.25.0`; closed #18–#22 with per-fix comments.
- Board: all 8 build tasks done with gate-resolution comments + `runs/metrics.jsonl` entries; documents created — "Design: 0.25.0 issue-fix batch", "Investigation: sticky vs hub routing after a handoff" (12-system survey), "Decision: keep sticky handoffs as the only routing topology"; intake note "Scope work — 2026-08-25".

## Decisions

- Sticky handoffs stay Kuralle's only routing topology; per-turn re-classification (the #21 feature ask) is rejected with reasons — every surveyed conversational peer defaults sticky-with-local-exits, and hostLoop's activeFlow constraint makes a hub degenerate on SOP-driven turns. Recorded in the Decision document, on the task, and as a follow-up comment on #21. Owner-authorized this session.
- `globalRoutes` (Retell global-node pattern, zero extra model calls) is the reserved escape — parked, not built.
- Per-package changelogs permanently point at the root CHANGELOG (fixes the stale-tarball-notes problem structurally).

## Blocked / needs human

- `OPENAI_API_KEY` has no credits (`credit_balance_exhausted`) — the memory-concierge example and pi-driver-stress live scenarios cannot run until restored.
- `GOOGLE_GENERATIVE_AI_API_KEY` is invalid (auth error). `XAI_API_KEY` works but the team only has `grok-3-mini`.
- Long-standing from a prior session: the leaked Cloudflare R2 S3 access key (id `837f…`) still authenticates — revoke it in Cloudflare.

## Still open

- Backlog (trigger-gated, full lane): "Compose globalRoutes into every answering specialist's route table" — release only with cited deployment evidence of route-table maintenance pain; design sketch is in the task and the Decision document.
- The wider board frontier untouched by this session: "Implement file-based agents (RFC 0001)" and the other pre-existing todo/scope items (prompt-cache, memory/security scope work).
- Unmeasured: the ~300–800 ms classifier-hop figure in the investigation is inferred from surveyed platforms, not benchmarked in Kuralle.

## Suggested next

- Restore the OpenAI credits and fix the Google key, then re-run the pi-driver-stress smallest scenario live end-to-end.
- Pull the next frontier item with `get_next_task` — "Implement file-based agents (RFC 0001)" is the standing todo.
- Fold two session lessons into `.agents/factory/` policy: make full-package suites the worker gate default in briefs (the R-07 blocker lived outside the subset gate), and add "diff every action item against the tree before gating" to the verification sequence (cursor workers skipped one item per multi-item task, twice).

## Suggested skills

- `/plandesk-standup` to rebuild context from this file next session.
- `/plandesk-autonomy /plandesk-foreman next` to resume the frontier.
- `/plandesk-groom-task all scope` before releasing any of the older scope column.
