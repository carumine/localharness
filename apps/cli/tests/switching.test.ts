import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@localharness/core";
import { decideProfileSwitch } from "../src/chat/switching.js";

const localProfile = {
  ...DEFAULT_CONFIG,
  model: { ...DEFAULT_CONFIG.model, apiBase: "http://127.0.0.1:8080/v1" },
};
const remoteProfile = {
  ...DEFAULT_CONFIG,
  model: {
    ...DEFAULT_CONFIG.model,
    apiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
};

describe("decideProfileSwitch", () => {
  it("always calls the profile's own endpoint without accepting replay state", () => {
    const decision = decideProfileSwitch({
      env: { LOCALHARNESS_API_BASE: "http://127.0.0.1:9999/v1" },
      currentApiBase: "http://127.0.0.1:9999/v1",
      current: localProfile,
      next: remoteProfile,
    });
    expect(decision.apiBase).toBe(
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
    );
    expect(decision.notes[0]).toContain("LOCALHARNESS_API_BASE override dropped");
    expect(decision).not.toHaveProperty("replay");
  });

  it("stays silent when there is nothing to disclose", () => {
    const decision = decideProfileSwitch({
      env: {},
      currentApiBase: localProfile.model.apiBase,
      current: localProfile,
      next: remoteProfile,
    });
    expect(decision.notes).toEqual([]);
  });

  it("discloses session-scoped servers that a switch does not change", () => {
    const withMcp = {
      ...remoteProfile,
      mcp: { servers: { extra: { command: "echo" } } },
    };
    const decision = decideProfileSwitch({
      env: {},
      currentApiBase: localProfile.model.apiBase,
      current: localProfile,
      next: withMcp,
    });
    expect(
      decision.notes.some((note) => note.includes("MCP servers are session-scoped")),
    ).toBe(true);
  });
});
