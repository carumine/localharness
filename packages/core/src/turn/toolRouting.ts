/**
 * Deterministic, session-stable resolution of the P1A tool-routing allowlist.
 *
 * The allowlist narrows ONLY what the provider sees. The host registry keeps
 * every adapter, so admission policy, approval flow, execution and mutation
 * verification are untouched; a hidden tool is simply never advertised to the
 * model and therefore cannot be requested through the normal schema path.
 *
 * Resolution happens once per session, before the first generation, because
 * the result must be identical for every generation: changing the tool schema
 * mid-session would invalidate the reusable provider prefix (KV cache), which
 * is precisely the cost this feature exists to avoid. There is no fallback —
 * an allowlist that names a tool the host does not register is a configuration
 * mistake and is rejected outright, never silently widened or narrowed to
 * something else.
 *
 * Conditional groups (P1, step 3) live inside that same single resolution.
 * "Load a group only when the task needs it" is honored at the one instant
 * where it is free — before the prompt has a prefix to invalidate — and the
 * signal is the session's opening request, matched literally by the host. It
 * is deliberately not a mid-session escalation: an A/B run on transaction receipts
 * priced that class of rewrite at tens of thousands of re-processed tokens,
 * and adding a group to the head of the prompt would invalidate strictly more
 * than the reasoning rewrite it rejected.
 */

import { ConfigError } from "../config/primitives.js";
import type { ToolRoutingGroup, ToolRoutingPolicy } from "./options.js";

/**
 * Resolve the routing allowlist against the live catalog.
 *
 * Returns `undefined` when routing is off (the full catalog stays visible, in
 * its original order). Otherwise returns the set of provider-visible tool
 * names. Ordering is deliberately NOT encoded here: the caller projects the
 * catalog in its own stable order and keeps only the names in the returned
 * set, so the result always follows the catalog, never the allowlist.
 *
 * @throws ConfigError when `include` names a tool that is not registered.
 */
export function resolveVisibleToolNames(
  routing: ToolRoutingPolicy | undefined,
  catalogNames: Iterable<string>,
): ReadonlySet<string> | undefined {
  if (routing === undefined) return undefined;
  if (routing.include.length === 0) {
    throw new ConfigError("agent.toolRouting.include must not be empty");
  }
  const catalog = new Set(catalogNames);
  const visible = new Set<string>();
  for (const name of routing.include) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new ConfigError(
        "agent.toolRouting.include entries must be non-empty strings",
      );
    }
    if (visible.has(name)) {
      throw new ConfigError(
        `agent.toolRouting.include lists "${name}" more than once`,
      );
    }
    if (!catalog.has(name)) {
      throw new ConfigError(
        `agent.toolRouting.include names "${name}", which is not in the tool catalog`,
      );
    }
    visible.add(name);
  }
  // Groups are validated here, at construction, even though they are SELECTED
  // later: a group naming a tool the host does not register must fail when the
  // session is built, not halfway through a task when a trigger word finally
  // appears.
  assertGroupsResolvable(routing.groups, catalog);
  return visible;
}

/** Reject a group definition that could not be honored as written. */
function assertGroupsResolvable(
  groups: readonly ToolRoutingGroup[] | undefined,
  catalog: ReadonlySet<string>,
): void {
  if (groups === undefined) return;
  if (groups.length === 0) {
    throw new ConfigError(
      "agent.toolRouting.groups must not be empty when present",
    );
  }
  const seenGroups = new Set<string>();
  for (const group of groups) {
    const path = `agent.toolRouting.groups.${group.name}`;
    if (typeof group.name !== "string" || group.name.trim() === "") {
      throw new ConfigError(
        "agent.toolRouting.groups entries must have a non-empty name",
      );
    }
    if (seenGroups.has(group.name)) {
      throw new ConfigError(
        `agent.toolRouting.groups lists "${group.name}" more than once`,
      );
    }
    seenGroups.add(group.name);
    if (group.include.length === 0) {
      throw new ConfigError(`"${path}.include" must not be empty`);
    }
    if (group.when.length === 0) {
      throw new ConfigError(`"${path}.when" must not be empty`);
    }
    const seenTools = new Set<string>();
    for (const name of group.include) {
      if (typeof name !== "string" || name.trim() === "") {
        throw new ConfigError(`"${path}.include" entries must be non-empty strings`);
      }
      if (seenTools.has(name)) {
        throw new ConfigError(`"${path}.include" lists "${name}" more than once`);
      }
      seenTools.add(name);
      if (!catalog.has(name)) {
        throw new ConfigError(
          `"${path}.include" names "${name}", which is not in the tool catalog`,
        );
      }
    }
    const seenTriggers = new Set<string>();
    for (const word of group.when) {
      if (typeof word !== "string" || word.trim() === "") {
        throw new ConfigError(`"${path}.when" entries must be non-empty strings`);
      }
      if (seenTriggers.has(word)) {
        throw new ConfigError(`"${path}.when" lists "${word}" more than once`);
      }
      seenTriggers.add(word);
    }
  }
}

/**
 * Whole-word, case-insensitive, literal containment.
 *
 * The boundary is applied only on the sides where the trigger word itself ends
 * in a word character, so "git" cannot fire on "legitimate" while a word like
 * ".sql" or "package.json" still matches where it really appears. No stemming,
 * no synonyms, no fuzzy distance: a rule a human can predict by reading it is
 * worth more here than one that catches a few more phrasings.
 */
function mentions(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordCharacter = /[\p{L}\p{N}_]/u;
  const prefix = wordCharacter.test(word[0] ?? "") ? "(?<![\\p{L}\\p{N}_])" : "";
  const suffix = wordCharacter.test(word[word.length - 1] ?? "")
    ? "(?![\\p{L}\\p{N}_])"
    : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "iu").test(text);
}

/** The catalog one session will advertise, plus which groups earned a place. */
export interface ResolvedToolRouting {
  /** Provider-visible names, or undefined when routing is off. */
  visible: ReadonlySet<string> | undefined;
  /** Activated group names, in configuration order. Audit only. */
  activatedGroups: readonly string[];
}

/**
 * Resolve the session catalog from the base allowlist and the opening request.
 *
 * `seedText` is the first user message of the session — the live one for a new
 * chat, the first one already in the replayed history for a resumed chat, so a
 * reopened session reproduces the catalog it originally had instead of
 * silently advertising a different one against a cached prefix.
 *
 * Called exactly once per session. The result is frozen afterwards: see the
 * ToolRoutingPolicy contract for why mid-session changes are not an option.
 */
export function resolveRoutedToolNames(
  routing: ToolRoutingPolicy | undefined,
  catalogNames: Iterable<string>,
  seedText: string,
): ResolvedToolRouting {
  const catalog = [...catalogNames];
  const base = resolveVisibleToolNames(routing, catalog);
  if (routing === undefined || base === undefined) {
    return { visible: undefined, activatedGroups: [] };
  }
  const visible = new Set(base);
  const activatedGroups: string[] = [];
  for (const group of routing.groups ?? []) {
    if (!group.when.some((word) => mentions(seedText, word))) continue;
    activatedGroups.push(group.name);
    for (const name of group.include) visible.add(name);
  }
  return { visible, activatedGroups };
}
