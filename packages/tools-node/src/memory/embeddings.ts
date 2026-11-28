/**
 * Embeddings for memory search, from an OpenAI-compatible `/embeddings`
 * endpoint — a llama-server started with `--embedding`, for one.
 *
 * Only ever optional. A store whose endpoint is down still answers by full
 * text, and says so: the caller never has a failed embedding turned into a
 * failed search.
 */

import type { MemoryEmbeddingsConfig } from "@localharness/core";

export interface Embedder {
  /** What the vectors are stored under: vectors of two models never meet. */
  readonly model: string;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

/** Characters of one text sent for embedding; the head carries the meaning. */
const MAX_EMBED_CHARS = 4_000;

export function httpEmbedder(
  config: MemoryEmbeddingsConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Embedder {
  const apiKey = config.apiKeyEnv ? env[config.apiKeyEnv] : undefined;
  return {
    model: config.model ?? config.apiBase,
    async embed(texts) {
      if (texts.length === 0) return [];
      const response = await fetchImpl(`${config.apiBase}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          input: texts.map((text) => text.slice(0, MAX_EMBED_CHARS)),
          ...(config.model ? { model: config.model } : {}),
        }),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`embedding endpoint answered ${response.status}`);
      }
      const payload = (await response.json()) as {
        data?: { embedding?: unknown; index?: unknown }[];
      };
      const data = payload.data ?? [];
      if (data.length !== texts.length) {
        throw new Error(`embedding endpoint returned ${data.length} vectors for ${texts.length} texts`);
      }
      const ordered = [...data].sort(
        (a, b) => (typeof a.index === "number" ? a.index : 0) - (typeof b.index === "number" ? b.index : 0),
      );
      return ordered.map((item) => {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error("embedding endpoint returned an empty vector");
        }
        return normalized(Float32Array.from(item.embedding as number[]));
      });
    },
  };
}

/** Unit length, so a dot product is the cosine similarity. */
export function normalized(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return vector;
  return vector.map((value) => value / norm);
}

export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += a[index]! * b[index]!;
  return sum;
}
