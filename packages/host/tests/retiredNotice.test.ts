import { describe, expect, it } from "vitest";
import { RETIRED_KEYS, validateConfig } from "@localharness/core";
import { retiredKeysNotice } from "../src/retiredKeysNotice.js";

describe("retiredKeysNotice", () => {
  it("stays silent when retiredKeys is absent", () => {
    expect(retiredKeysNotice(validateConfig({}))).toBeUndefined();
  });

  it("stays silent when retiredKeys is empty", () => {
    const config = { ...validateConfig({}), retiredKeys: [] };

    expect(retiredKeysNotice(config)).toBeUndefined();
  });

  it("accepts the host-settings result used by remote mode", () => {
    expect(retiredKeysNotice({ retiredKeys: ["mirror"] })).toBe(
      "Configuration: 1 settings are no longer needed and are ignored (mirror); you can delete them.",
    );
  });

  it("reports the count and paths in one sentence", () => {
    const config = validateConfig({
      agent: {
        toolRouting: ["old"],
        stagnation: null,
        reanchorPolicy: "old",
      },
    });

    expect(retiredKeysNotice(config)).toBe(
      "Configuration: 3 settings are no longer needed and are ignored (agent.toolRouting, agent.stagnation, agent.reanchorPolicy); you can delete them.",
    );
  });

  it("reports all retired keys in one sentence", () => {
    const config = { ...validateConfig({}), retiredKeys: [...RETIRED_KEYS] };
    const notice = retiredKeysNotice(config);

    expect(notice).toBe(
      `Configuration: ${RETIRED_KEYS.length} settings are no longer needed and are ignored (${RETIRED_KEYS.join(", ")}); you can delete them.`,
    );
    expect(notice).not.toContain("\n");
    expect(notice?.match(/\.(?=\s|$)/g)).toHaveLength(1);
    for (const key of RETIRED_KEYS) {
      expect(notice).toContain(key);
    }
  });
});
