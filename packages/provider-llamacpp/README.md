# @localharness/provider-llamacpp

OpenAI-compatible streaming client for llama.cpp and ik_llama servers, with
metrics and a degeneration guard. It
knows nothing about tools or the filesystem. Tests:
`npm test -w @localharness/provider-llamacpp`.

See [ARCHITECTURE.md](../../ARCHITECTURE.md).

Both engines use the same client and `model.apiBase` profile setting. No engine
name or heuristic build detection is required. Start the server with its Jinja
chat template enabled for reasoning and tool calls.

- Requested reasoning effort is sent both at the top level and through
  `chat_template_kwargs` for older ik builds. `none` maps to
  `enable_thinking: false` in the template, never to template effort `none`.
  Unset options leave server defaults intact. `preserveThinking` is merged
  into the same kwargs without dropping the reasoning setting.
- Prefix reuse comes from `timings.cache_n` when present, otherwise from
  `usage.prompt_tokens_details.cached_tokens`. Missing counts stay unknown;
  native `tokens_cached` and subtraction from prompt totals are not used.
  `processedPromptTokens` remains the server's `timings.prompt_n`.
- `firstTokenMs` and `elapsedMs` use a monotonic clock started before HTTP
  fetch, so header/prefill waiting is included. First token includes reasoning
  and tool-call deltas. `modelTimeMs` remains the server's compute clock.
- `/props` prefers the generation settings' context size and accepts the
  top-level `n_ctx` as a fallback for a single-slot server. A shared top-level
  context is not reported as a per-slot budget. Missing capabilities remain
  unknown.

This does not change sampling settings, tool execution, model weights or the
speculative decoding policy. Correctly forwarding an explicit reasoning option
can change output on an old server that previously ignored it.
