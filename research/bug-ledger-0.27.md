# Bug ledger: 0.27.0

Sixteen defects found while auditing 0.27.0. Each entry gives the symptom, the wrong decision in the
code, the chosen fix, and the check that proves it. Status changes with the commit that fixes it.

Evidence: **R** = reproduced by running it. **S** = found by reading the source.

| # | Area | Defect | Severity | Evidence | Status |
|---|---|---|---|---|---|
| 1 | messaging-meta | WhatsApp customers without a phone number share one session | critical | R | fixed |
| 2 | messaging-meta | Replies are addressed to the thread ID, and leave from the wrong business number | critical | R | fixed |
| 3 | core | Telemetry exports content that `recordInputs` / `recordOutputs` forbid | high | R | fixed |
| 4 | redis-store | `fromNodeRedis` and `fromIORedis` lose every client method | high | R | fixed |
| 5 | core | Image and voice turns retrieve with the previous question | high | R | fixed |
| 6 | rag, vectorize-store | Search results carry empty text | high | R | fixed |
| 7 | engagement | The interactive renderer replaces text with the menu | high | R | fixed |
| 8 | core | A menu the user already answered is sent again | medium | R | fixed |
| 9 | core | An input that matches no choice ends the flow | medium | R | fixed |
| 10 | messaging-meta, core | Example servers misroute every choice | medium | R | fixed |
| 11 | widget | The widget never reports streaming and never queues messages | medium | S | fixed |
| 12 | core | Completed runs stay `running` | medium | R | fixed |
| 13 | rag | `KnowledgeFs` finds nothing through a shared keyword index | medium | R | fixed |
| 14 | hono-server | Saving a flow with an unknown tool returns 500 | low | R | fixed |
| 15 | core, engagement | Control calls use deprecated `generateObject` and send a temperature the model ignores | low | R | fixed |
| 16 | core | The `composePolicies` contract contradicts its code | low | S | fixed |

## Order

```
2 thread ID codec ──> 1 customer identity
15 one structured-call helper ──> 3 telemetry on every call
9 unmatched input parks ──> 8 menu sent when the flow parks ──> 10 typed decide and examples
6 text on every hit ──> 13 one chunk ID
4, 5, 7, 11, 12, 14, 16 stand alone
all ──> full gate
```

## 1. WhatsApp customers without a phone number share one session

- **Symptom:** two customers' messages land in session `whatsapp:<number>:`. The model sees the first
  customer's message while answering the second.
- **Wrong decision:** a missing sender becomes `''` and an empty ID is a valid thread. Meta omits `from`
  and `wa_id` for people who use usernames, and sends `from_user_id` / `user_id`.
- **Fix:** resolve identity as phone number, else business-scoped user ID. An event with no identity is
  dropped and reported, never given a thread. Phone number first keeps existing sessions.
- **Proof:** two username-only customers get two sessions and replies use `recipient`.
- **Known limit:** a customer whose phone number disappears later starts a new thread. Linking the two
  needs a stored alias.

## 2. Replies are addressed to the thread ID

- **Symptom:** `to: "whatsapp:<number>:<customer>"`. A reply to a second business number leaves from the
  configured one.
- **Wrong decision:** clients build thread IDs but nothing parses them, and the pipeline passes the
  thread ID as the recipient.
- **Fix:** one thread ID codec (encode and decode round-trip, malformed IDs throw) used by all three Meta
  clients. Sends resolve address and sender from it. A bare recipient still works.
- **Proof:** the request body and path seen by a stub Graph server, for every send method.

## 3. Telemetry ignores the privacy settings

- **Symptom:** exported spans hold the user's message and the reply with both settings false.
- **Wrong decision:** options are computed into `ctx.telemetry`, which nothing reads. The AI SDK records
  everything unless each call opts out.
- **Fix:** pass the options on every call that has a run context. The OpenTelemetry integration Kuralle
  registers applies the configured setting to calls that state none.
- **Proof:** no exported attribute, event or status contains the content, including calls made outside a run.

## 4. Redis adapters lose the client

- **Symptom:** "Redis client missing command: get".
- **Wrong decision:** `{...client}` copies own properties; real clients keep commands on the prototype.
- **Fix:** delegate to the client instead of copying it.
- **Proof:** tests use the real client classes against a Redis server.

## 5. Image and voice turns use the previous question

- **Symptom:** a photo with a caption retrieves with the earlier turn's text.
- **Wrong decision:** four private "latest user text" helpers skip any message that is not a string.
- **Fix:** use `latestUserMessageText`, which already states the rule, and delete the copies.
- **Proof:** the query seen by the retriever, memory preload and goal tracking.

## 6. Search results carry empty text

- **Symptom:** a keyword-only hit ranks first with `text: ""`. Vectorize returns `""` for everything.
- **Wrong decision:** fusion reads text only from vector matches; Vectorize discards the document on write
  and reads a key nothing wrote.
- **Fix:** keyword hits carry their text. Vectorize stores the document with the vector and rejects an
  entry over the platform limit with a clear error.
- **Proof:** a keyword-only hit has text with both keyword indexes; a Vectorize round trip returns it.

## 7. The renderer replaces text with the menu

- **Symptom:** text plus a menu becomes the menu twice, and the question is lost.
- **Wrong decision:** the middleware rewrites every request of a turn that contains a menu.
- **Fix:** rewrite only the request that is the menu.
- **Proof:** text then one menu.

## 8. An answered menu is sent again

- **Symptom:** after "Billing" the customer gets the billing question and then the old menu.
- **Wrong decision:** the menu is sent on entering the node, before knowing whether this turn answers it.
- **Fix:** send it when the flow stops to wait there.
- **Proof:** answered in the same turn, no menu; waiting, exactly one.

## 9. Unmatched input ends the flow

- **Symptom:** "hello, I need help" returns `__none`, which reaches the author's `decide`.
- **Wrong decision:** a framework sentinel is passed to author code as though it were a choice.
- **Fix:** on a choice node, no match means stay and ask again.
- **Proof:** the greeting gets the menu; `decide` never receives `__none`.

## 10. Example servers misroute choices

- **Symptom:** every tap falls through to the default branch.
- **Wrong decision:** the examples compare an object with a string; `decide` takes `unknown`, so it compiles.
- **Fix:** correct the examples and infer the `decide` argument from `schema`.
- **Proof:** the wrong comparison no longer type-checks; tapping Billing reaches billing.

## 11. The widget never reports streaming

- **Symptom:** no typing state, and messages sent mid-reply are not queued.
- **Wrong decision:** a boolean with no writer for `true`.
- **Fix:** set it when a message is sent, and drain the queue on every ending, including errors.
- **Proof:** a fake socket drives send, reply, error and disconnect.

## 12. Completed runs stay `running`

- **Symptom:** finished flow runs and idle chats are both listed as `running`.
- **Wrong decision:** only a conversation outcome marks a run finished.
- **Fix:** a flow run that ended is `finished`. A conversation waiting for its user is not running.
- **Proof:** run lists after completion, and a crashed run is still recovered.

## 13. `KnowledgeFs` finds nothing through a shared index

- **Symptom:** zero hits with an index filled by `RagPipeline`.
- **Wrong decision:** each writer invents its own chunk ID.
- **Fix:** key the index by the store entry's ID.
- **Proof:** the same query hits through both indexes.

## 14. Unknown tool returns 500

- **Wrong decision:** the mutation handler recognises conflicts only.
- **Fix:** definition problems map to 422 with the same issue list as other validation errors.
- **Proof:** the HTTP status and body.

## 15. Deprecated structured calls and ignored temperature

- **Wrong decision:** nine call sites each call `generateObject` with a fixed temperature.
- **Fix:** one helper over `generateText` with structured output. It learns from the provider's own
  warning that a model ignores temperature, and stops sending it, instead of guessing from model names.
- **Proof:** no deprecation warning; the second call to such a model has no temperature.

## 16. `composePolicies` contract

- **Wrong decision:** the comment says the first non-allow decision wins. Any deny wins, which is right,
  but with two `ask` decisions the last one is shown.
- **Fix:** any deny wins, otherwise the first ask. State it.
- **Proof:** both orders.
