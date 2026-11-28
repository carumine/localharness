/**
 * Config validation, given files nobody would write on purpose.
 *
 * A configuration file is the one input a user edits by hand, which makes it
 * the one input that arrives wrong: a typo'd key, a string where a number
 * belongs, a section replaced by an array, a value from a future version. The
 * rule is that every one of those produces a ConfigError a human can read —
 * never a TypeError from three layers down, and never a config object that
 * silently lost a field the rest of the product assumes is there.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { ConfigError } from "../src/config/primitives.js";
import { validateConfig } from "../src/config/validate.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The junk a hand-edited YAML file actually turns into. */
const JUNK: unknown[] = [
  null,
  undefined,
  0,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "",
  "true",
  [],
  [1, 2, 3],
  {},
  { unknown: true },
  true,
  { toString: null },
];

/** Walk a config-shaped object and corrupt one leaf or one section. */
function corrupt(value: unknown, random: () => number, depth = 0): unknown {
  if (depth > 3 || typeof value !== "object" || value === null) {
    return JUNK[Math.floor(random() * JUNK.length)];
  }
  const clone: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  const keys = Object.keys(clone);
  if (keys.length === 0) return JUNK[Math.floor(random() * JUNK.length)];
  const key = keys[Math.floor(random() * keys.length)]!;
  const choice = random();
  if (choice < 0.25) {
    delete clone[key];
  } else if (choice < 0.5) {
    // The typo case: a plausible key that does not exist.
    clone[`${key}X`] = clone[key];
    delete clone[key];
  } else if (choice < 0.75) {
    clone[key] = JUNK[Math.floor(random() * JUNK.length)];
  } else {
    clone[key] = corrupt(clone[key], random, depth + 1);
  }
  return clone;
}

describe("config validation under corruption", () => {
  it("answers with a readable error, never with a crash", () => {
    const random = mulberry32(20260815);
    for (let round = 0; round < 500; round += 1) {
      const raw = corrupt(structuredClone(DEFAULT_CONFIG), random);
      let result: unknown;
      try {
        result = validateConfig(raw);
      } catch (error) {
        // The contract is the error TYPE: a ConfigError carries a sentence a
        // user can act on, while a TypeError means the validator was surprised
        // by its own input and stopped somewhere arbitrary.
        expect(error, `round ${round}: ${JSON.stringify(raw)?.slice(0, 200)}`).toBeInstanceOf(
          ConfigError,
        );
        expect((error as Error).message.length).toBeGreaterThan(0);
        continue;
      }
      // Accepted: then the result must be complete, because everything
      // downstream reads these sections without checking.
      const config = result as typeof DEFAULT_CONFIG;
      expect(config.model, `round ${round}`).toBeDefined();
      expect(config.agent, `round ${round}`).toBeDefined();
      expect(config.tools, `round ${round}`).toBeDefined();
      expect(config.editing, `round ${round}`).toBeDefined();
      expect(typeof config.tools.shell, `round ${round}`).toBe("string");
    }
  }, 60_000);

  it("names the offending key when a section is unknown", () => {
    try {
      validateConfig({ tools: { shel: "bash" } });
      throw new Error("an unknown key was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      // Saying WHICH key is what turns a rejection into a fix.
      expect((error as Error).message).toContain("shel");
    }
  });
});
