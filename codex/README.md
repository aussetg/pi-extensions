# Codex

OpenAI Codex model routing, quota reporting, and quota fallback.

## Quota fallback

When the ChatGPT plan is out of quota, the session runs on `zai/glm-5.3` instead:

- **Conversation start** — `session_start` probes `chatgpt.com/backend-api/wham/usage` before
  the first prompt is built, so the initial system prompt and tool profile match the model that
  will actually run. Out of quota → switch to glm-5.3 before the first request.
- **Manual selection** — selecting a codex model while out of quota redirects to glm-5.3.
- **Mid-conversation** — a terminal usage-limit error on a codex request drops the dead assistant
  message from context, appends a visible note, switches to glm-5.3, and retries the turn once.
  Transient throttles keep using codex and Pi's retry machinery.

Detection combines the usage endpoint (`rate_limit_reached_type`, `limit_reached`, `allowed`, full
windows) and the surfaced error signature (`usage limit`, `insufficient_quota`, …). The probe is
cached for 5 minutes and fails open: if the backend cannot be reached, codex stays selected.

Override the fallback with `PI_CODEX_FALLBACK_MODEL=provider/model` (default `zai/glm-5.3`).

## /quota

Shows ChatGPT plan usage, window state, and reset times. Works from any active model: auth
resolves through any registered codex model, so it can answer "has it reset yet?" while the
session runs on the fallback.

## Autoswitch

`openai/*` and `opencode/*` models that also exist under `openai-codex` are shadowed and
redirected to the codex variant when subscription auth is available.

## Compaction

This extension does not customize compaction. Pi's built-in textual compaction owns manual
`/compact`, post-turn threshold compaction, overflow recovery, persistence, resume, `/tree`, and
`/fork` behavior.

No compaction lifecycle hooks or commands are registered, and normal provider requests are left
unchanged.

## Provider-native compaction design

The following is retained as a design note only. It is not implemented or installed.

### Stock-compatible provider-boundary compaction

Provider-native compaction can be implemented entirely as an extension by calling the ChatGPT Codex
`/codex/responses` endpoint with the finalized Responses input followed by:

```json
{"type":"compaction_trigger"}
```

A safe implementation would require exactly one encrypted `compaction` output item and a completed
response, persist that opaque item in Pi's compaction details, bind it to the exact API/provider/model,
and begin a new stateless response chain from it. This can replace Pi's textual summary for manual,
threshold, and overflow events without modifying Pi.

Its limitation is timing: it only compacts between provider requests. It cannot compact and continue
inside one long inference response.

### Same-stream compaction

The ChatGPT subscription backend also accepts automatic context management:

```json
{"context_management":[{"type":"compaction","compact_threshold":204000}]}
```

For GPT-5.6, 204K is 75% of the 272K-token context window. The server can emit an encrypted
`compaction` item, prune context, and continue the same inference; one response may emit multiple
checkpoints. A forced 1,000-token probe returned HTTP 200 with
`compaction → message → compaction`, encrypted content, and `response.completed`. Thresholds below
1,000 are rejected.

Merely injecting `context_management` is not durable in current stock Pi. Its Responses stream
processor discards `compaction` output items before extensions can observe them, so the checkpoint is
lost on reconnect, resume, cache reset, or a stateless request.

A clean implementation requires a small upstream provider-state seam:

1. Add optional opaque `providerState` to `AssistantMessage` in `packages/ai/src/types.ts`.
2. In `packages/ai/src/api/openai-responses-shared.ts`, collect `compaction` items from
   `response.output_item.done` and terminal `response.output`, retaining output indexes.
3. Store them under a versioned OpenAI Responses state key. Existing session JSONL serialization then
   persists them without session-manager changes.
4. During Responses history conversion, reinsert state only when API, provider, and model exactly
   match the assistant message that created it.
5. Enable `context_management` in the extension. On the next stateless request, retain the newest
   compaction item and everything after it, and clear `previous_response_id` when starting the new
   response chain.
6. Keep explicit provider-boundary compaction as fallback for `/compact`, overflow recovery, and
   providers without streamed-state support.

The implementation must fail closed on missing, malformed, or model-mismatched state. It should not
encode opaque state in thinking blocks, replace the complete Codex provider, or alter `/tree` and
`/fork`. Validation should cover multiple checkpoints in one response, tool loops, reconnect/resume,
cache reset, model switching, images, and context injected by other extensions.
