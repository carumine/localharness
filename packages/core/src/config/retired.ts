/**
 * Settings whose behavior has been removed, kept here so old configuration
 * files can still be loaded and their ignored settings can be reported.
 */
export const RETIRED_KEYS: readonly string[] = [
  "mirror",
  "webHost.mirror",
  "agent.contextEpoch",
  "agent.toolRouting",
  "agent.observationProjection",
  "agent.stagnation",
  "agent.progressNudge",
  "agent.reanchorPolicy",
  "agent.maxToolDepth",
  "agent.maxReadOnlyDepth",
  "browser",
  "tools.browserPolicy",
  "tools.extendedCodeIntelligence",
  "consult",
  "delegate",
  "tools.delegationPolicy",
  "privacy.blockedTerms",
  "privacy.allowedTerms",
  "privacy.onFinding",
  "memory.codeIndex",
  "memory.embeddings",
  "agent.turnCost",
  "model.topK",
  "model.topP",
  "model.repeatPenalty",
  "model.repeatLastN",
  "model.dryMultiplier",
  "model.preserveThinking",
  "tools.backgroundProcesses",
  "transcripts.maxTotalBytes",
  "web.fetch",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface StripResult {
  value: Record<string, unknown>;
  found: boolean;
}

/**
 * Remove one dotted path without looking at the retired value. Only objects
 * on the path to that value are copied; every other reference is preserved.
 */
function stripPath(
  object: Record<string, unknown>,
  segments: readonly string[],
): StripResult {
  const [head, ...rest] = segments;
  if (head === undefined || !Object.hasOwn(object, head)) {
    return { value: object, found: false };
  }
  if (rest.length === 0) {
    const cleaned = { ...object };
    delete cleaned[head];
    return { value: cleaned, found: true };
  }
  const child = object[head];
  if (!isPlainObject(child)) return { value: object, found: false };
  const stripped = stripPath(child, rest);
  if (!stripped.found) return { value: object, found: false };
  return { value: { ...object, [head]: stripped.value }, found: true };
}

/**
 * Remove retired settings without inspecting or validating their values.
 * Paths may name leaves at any depth or whole sections. The input is never
 * mutated, untouched values keep their references, and each reported name is
 * unique. The optional path list is a test seam for future retired sections;
 * normal callers use RETIRED_KEYS.
 */
export function stripRetiredKeys(
  raw: unknown,
  paths: readonly string[] = RETIRED_KEYS,
): {
  config: unknown;
  retiredKeys: string[];
} {
  if (!isPlainObject(raw)) return { config: raw, retiredKeys: [] };

  let config = { ...raw };
  const retiredKeys: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const segments = path.split(".").filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;
    const stripped = stripPath(config, segments);
    if (!stripped.found) continue;
    config = stripped.value;
    retiredKeys.push(path);
  }
  return { config, retiredKeys };
}
