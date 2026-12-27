/**
 * The surface matrix is only worth publishing if it cannot quietly become
 * false. Two things are checked here: that every capability answers for all
 * all hosts, and that each claim still matches the host source it names.
 *
 * The second check is the one that earns its keep. A capability added to the
 * extension, or removed from the CLI, fails this test — which is the moment
 * someone still remembers why it changed.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "@localharness/core";
import { describe, expect, it } from "vitest";
import {
  describeHostSurface,
  HOST_CAPABILITIES,
  verifyTraitEvidence,
  type HostId,
} from "../src/surface.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const hosts: HostId[] = ["vscode", "cli", "web"];

describe("host surface matrix", () => {
  it("answers for every host, with a reason", () => {
    for (const capability of HOST_CAPABILITIES) {
      for (const host of hosts) {
        const trait = capability.byHost[host];
        expect(trait, `${capability.id}/${host}`).toBeDefined();
        // A bare "no" is what makes a matrix useless: the note is the part a
        // reader needs to know whether the gap is a choice or a task.
        expect(trait.note.length, `${capability.id}/${host}`).toBeGreaterThan(0);
      }
    }
  });

  it("still matches the host sources it cites", async () => {
    const problems = await verifyTraitEvidence(async (file) => {
      try {
        return await readFile(path.join(repoRoot, file), "utf8");
      } catch {
        return undefined;
      }
    });
    expect(problems).toEqual([]);
  });

  it("derives the tool catalog from the real composition", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.tools.backgroundProcesses = false;
    const web = describeHostSurface({ host: "web", config });
    // The measured catalog plus run_command. The web row is the one that
    // proves the surface is computed and not typed: six common filesystem
    // tools, one shell tool and two web tools.
    expect(web.toolNames).toHaveLength(9);
    expect(web.toolNames).toEqual(
      expect.arrayContaining(["web_fetch", "web_search"]),
    );
    expect(web.toolNames).toContain("run_command");
    expect(web.toolNames).toEqual(
      expect.arrayContaining(["edit_file", "write_file", "delete_file"]),
    );
    expect(web.toolNames).not.toContain("apply_patch");
    expect(web.toolNames).not.toContain("get_project_map");
  });

  it("does not add catalog tools when language servers are configured", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    const withoutServers = describeHostSurface({ host: "cli", config });
    config.lsp = {
      servers: {
        typescript: {
          command: "typescript-language-server",
          args: ["--stdio"],
          extensions: [".ts"],
        },
      },
    };
    const withServers = describeHostSurface({ host: "cli", config });

    expect(withServers.toolNames).toEqual(withoutServers.toolNames);
  });
});
