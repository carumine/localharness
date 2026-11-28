/**
 * @localharness/provider-llamacpp — streaming OpenAI-compatible adapter for a
 * local llama-server. Depends only on @localharness/protocol and the platform
 * fetch/streams APIs (Node >= 20).
 */

export * from "./client.js";
// The SSE reader and the metrics computation are how the client does its job,
// not something a host calls: they stay internal, with their own tests.
export type { ServerTimings, WallClock } from "./metrics.js";
