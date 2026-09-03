# Commerce agents on Kuralle

A port of Anthropic's [Claude for Commerce](https://github.com/anthropics/commerce-agents)
blueprint to Kuralle: a **shopping agent** a business embeds in its app for customers and a
**merchant agent** its staff use to run the back office, each defined once (prompt, skills,
tool contracts, gates) and run over four verticals — retail, travel, telecom, and
entertainment — through one `defineAgent` per role. The ten `SKILL.md` flows are copied
verbatim from the reference and disclosed through Kuralle's skills capability.

> Every company, brand, product, and person here is fictional; the only company is ACME.
> Nothing places an order, charges a card, or changes a live listing: `checkout` renders the
> cart for the host to complete, and every merchant write is staged until a person approves
> it on the portal's approve route.

## Run

```bash
bun install                                        # from the repository root
cd apps/examples/commerce-agents
cp .env.example .env                               # or keep one key set in the repo-root .env
bun run demo retail                                # API on :8000
bun run demo travel                                # :8001
bun run demo telecom                               # :8002
bun run demo entertainment                         # :8003
```

One provider key is enough. Anthropic is used when `ANTHROPIC_API_KEY` is set (the blueprint's
own defaults: `claude-sonnet-5` for shopping, `claude-opus-5` for the merchant,
`claude-haiku-4-5` for memory extraction); otherwise OpenAI (`gpt-4.1-mini`), then Google, then
xAI. `COMMERCE_SHOPPING_MODEL`, `COMMERCE_MERCHANT_MODEL`, `COMMERCE_MEMORY_MODEL`, and
`COMMERCE_ANALYSIS_MODEL` override the ids.

Talk to it without a browser:

```bash
bun run smoke -- --vertical retail                  # the storefront turns from the reference README
bun run smoke -- --vertical retail --merchant       # the portal turns, approving the staged change on its "card"
bun run smoke -- --vertical entertainment --turns 1
```

Or over HTTP, with the reference web apps' contract (`X-Session-Id`, SSE events named
`text_delta`, `tool_call`, `tool_result`, `ui`, `cart_update`, `change_update`, `progress`,
`turn_complete`):

```bash
SID=$(curl -s -X POST localhost:8000/api/session -H 'content-type: application/json' -d '{"user_id":"demo-user"}' | jq -r .session_id)
curl -N -X POST localhost:8000/api/chat -H "x-session-id: $SID" -H 'content-type: application/json' \
  -d '{"message":"I need a universal travel adapter that can charge a laptop."}'
```

## Layout

| Path | Contents |
|---|---|
| `src/common/` | What both roles share: fencing, memory (store, write filter, post-turn extraction), grounding matchers, the presentation runner, the tool frame over `defineTool`, the host turn relay |
| `src/shopping/` | Shopping types, `StorefrontBackend`, config, prompt, gates, presentation components, tools, `buildShoppingAgent` |
| `src/merchant/` | Merchant types, `MerchantBackend`, config, prompt, guardrails and `ChangeLedger`, gates, presentation components, the analysis delegate, tools, `buildMerchantAgent` |
| `src/demo/` | The Hono host (storefront routes + `/api/merchant` portal routes), model selection, fixture helpers, session index, memory seeding |
| `src/verticals/<vertical>/` | Each vertical's mock backends, presentation extensions, agent configs, and copied `data/` fixtures |
| `skills/shopping-agent/`, `skills/merchant-agent/` | The ten flows, unchanged |
| `test/` | Gates, guardrails, fencing, memory, prompt byte-stability, and every vertical booting |

## How the blueprint maps onto Kuralle

| Reference mechanism | Here |
|---|---|
| One model in a tool loop, no router | `defineAgent({ instructions, tools, skills })`; the runtime's AI SDK driver runs the loop |
| Skills as a prompt index plus `load_skill` | `skills: loadSkillsDir(...)`; Kuralle discloses name + description and serves the body through its own `load_skill` |
| Static prompt cached, per-request context after the breakpoint | `instructions` is the static half; the host passes the fenced context block as `callerInstructions`, which Kuralle folds into the volatile system region after the cached head |
| Presentation tools validated and enriched server-side, streamed as `ui` events | Each component is a `defineTool` whose input schema is the payload; the enrich hook joins session records and emits a Kuralle `custom` stream part the host relays as `ui` |
| Provenance state saved with the session | `session.workingMemory.__commerce_*` on the Kuralle session, so it rides whatever `SessionStore` the runtime uses |
| Cart gates, caps, staging provenance, guardrails, host approval | The same checks, inside the tools; a held call returns a result naming its gate |
| Host approval on `apply_change` | The portal's `/changes/{id}/apply` marks the id on the session state, then runs the same handler the agent's tool runs. With `MERCHANT_REQUIRE_HOST_APPROVAL=0`, `apply_change` carries `needsApproval: true` and pauses on a Kuralle approval interrupt the host resolves at `POST /api/merchant/approval` |
| Grounding rules forced with `tool_choice` | Kuralle cannot force a tool, so the host prefetches the read (the reference's Agent SDK path) and injects the fenced result with the same intro line; the policy rule, which has no prefetch form, stays prompt-only |
| Follow-through reminder | After a change request that ends with no `stage_*` call, the host runs one more turn with the reminder as input |
| Memory extraction after the turn | `MemoryRuntime.extract` over the exchange's user and assistant text, never tool results, through the same write filter as `save_memory` |
| Analysis delegate (`run_analysis`) | An isolated AI SDK `generateText` loop behind the tool, with the read tools, `execute_analysis_query` over an in-memory SQLite view (retail), `report_progress`, and a schema-validated `submit_analysis` |

Not ported: the reference's `eager_input_streaming` partial-frame rendering (Kuralle streams a
tool call once its arguments are complete), its `close_on_presentation` loop cut, the
Anthropic-only hosted code-execution sandbox and `web_search` server tools, and the eight
Next.js web apps. The SSE contract matches `examples/web-shared/protocol.ts`, so those apps
can be pointed at this API.

## Verify

```bash
bun test                      # 45 tests, no key needed
bun run typecheck
bun run smoke -- --vertical retail --merchant     # live; needs a key
```
