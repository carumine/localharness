/**
 * Found by a security review: a worker used its own profile's policy whatever
 * its parent allowed, and read any workspace file, .env included.
 */

import { describe, expect, it } from "vitest";
import type { PolicyFn } from "@localharness/core";
import type { ToolSpec } from "@localharness/protocol";
import { validateConfig } from "@localharness/core";
import { denySensitivePaths, stricterPolicy, workerToolsConfig } from "../src/worker.js";

const spec: ToolSpec = {
  name: "write_file",
  description: "write",
  parameters: { type: "object", properties: {} },
  readonly: false,
  category: "filesystem",
};
const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c1", name, arguments: args });
const allow: PolicyFn = () => ({ ruling: "allowed", reason: "tools.fileWritesPolicy=allow" });
const ask: PolicyFn = () => ({ ruling: "needs_confirmation", reason: "tools.fileWritesPolicy=ask" });
const deny: PolicyFn = () => ({ ruling: "denied", reason: "tools.fileWritesPolicy=deny" });

describe("a worker never gets more than its parent (S2)", () => {
  it("takes the stricter ruling, call by call", async () => {
    expect((await stricterPolicy(allow, ask)(call("write_file"), spec)).ruling).toBe("needs_confirmation");
    expect((await stricterPolicy(allow, deny)(call("write_file"), spec)).ruling).toBe("denied");
    expect((await stricterPolicy(deny, allow)(call("write_file"), spec)).ruling).toBe("denied");
    expect((await stricterPolicy(allow, allow)(call("write_file"), spec)).ruling).toBe("allowed");
  });

  it("says when the parent decided", async () => {
    expect((await stricterPolicy(allow, deny)(call("write_file"), spec)).reason).toContain("delegating profile");
  });

  it("keeps the worker's own policy when there is no parent", async () => {
    expect((await stricterPolicy(allow, undefined)(call("write_file"), spec)).ruling).toBe("allowed");
  });
});

describe("a worker does not read secrets (S4)", () => {
  const guarded = denySensitivePaths(allow);

  it("denies environment, key and credential files", async () => {
    for (const path of [".env", "config/.env.production", "certs/server.pem", "deploy/tls.key", "id_rsa", "src/main/resources/db-credentials.yml", "k8s/secret.yaml"]) {
      expect((await guarded(call("read_file", { path }), spec)).ruling, path).toBe("denied");
    }
  });

  it("checks every path of a multi-path call", async () => {
    expect((await guarded(call("read_files", { paths: ["README.md", ".env"] }), spec)).ruling).toBe("denied");
  });

  it("leaves ordinary files alone", async () => {
    for (const path of ["src/main/java/App.java", "README.md", "env/README.md", "docs/keyboard.md"]) {
      expect((await guarded(call("read_file", { path }), spec)).ruling, path).toBe("allowed");
    }
  });
});

describe("a worker never gets SSH (by design)", () => {
  it("builds its tools with sshPolicy blocked whatever its profile says", () => {
    const tools = validateConfig({ tools: { sshPolicy: "allow", terminalPolicy: "allow" } }).tools;
    expect(workerToolsConfig(tools).sshPolicy).toBe("blocked");
    expect(workerToolsConfig(tools).sensitiveFiles).toBe("deny");
    expect(workerToolsConfig(tools).terminalPolicy).toBe("allow");
  });
});
