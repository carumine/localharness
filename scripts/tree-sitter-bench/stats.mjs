/**
 * Deterministic order statistics for the benchmark. Pure functions: the same
 * input always yields the same output, independent of element order. No
 * rounding happens here; presentation rounds once, at the end.
 */

/**
 * Linear-interpolation quantile (type 7): position (n-1)*probability on the
 * ascending sort, interpolating between the two enclosing elements.
 */
export function quantile(values, probability) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("quantile requires at least one value");
  }
  if (probability < 0 || probability > 1) {
    throw new Error(`probability must be within [0, 1], got ${probability}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * probability;
  const base = Math.floor(position);
  const next = sorted[base + 1];
  if (next === undefined) return sorted[base];
  const weight = position - base;
  return sorted[base] + weight * (next - sorted[base]);
}

/** count/min/p50/p95/max over the samples; throws on an empty sample set. */
export function summarize(values) {
  return {
    count: values.length,
    min: quantile(values, 0),
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    max: quantile(values, 1),
  };
}
