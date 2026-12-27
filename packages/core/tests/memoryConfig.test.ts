/** The memory configuration stays on this machine: there is no remote store. */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config.js";

const memory = (body: Record<string, unknown>) => validateConfig({ memory: { enabled: true, ...body } }).memory;

describe("memory is local", () => {
  it("refuses a remote store or a shared scope key", () => {
    expect(() => memory({ remote: { apiBase: "http://memory-host:8090" } })).toThrow();
    expect(() => memory({ workspaceKey: "lab" })).toThrow();
  });
});
