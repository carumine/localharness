/**
 * "LocalHarness: Open Configuration File": opens the file every host reads,
 * and offers a minimal profile when it does not exist. Nothing is written
 * unless the user answers Create.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseGlobalConfigCatalogText } from "@localharness/tools-node";
import { resetWindowStub, windowMock } from "../src/test/vscodeStub.js";
import { MINIMAL_CONFIG_YAML, openConfigurationFile } from "../src/openConfig.js";

describe("Open Configuration File", () => {
  let dir: string | undefined;
  afterEach(async () => {
    resetWindowStub();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("writes a profile the configuration loader accepts", () => {
    const catalog = parseGlobalConfigCatalogText(MINIMAL_CONFIG_YAML, "config.yaml", undefined);
    expect(catalog.active.name).toBe("local");
    expect(catalog.active.config.model.apiBase).toBe("http://127.0.0.1:8080/v1");
    expect(MINIMAL_CONFIG_YAML).not.toMatch(/^ {4}(agent|editing):/m);
    expect(MINIMAL_CONFIG_YAML).not.toContain("maxOutputTokens");
  });

  it("asks before creating a missing file, and writes nothing on dismissal", async () => {
    dir = await mkdtemp(join(tmpdir(), "lh-open-config-"));
    const path = join(dir, "sub", "config.yaml");
    await openConfigurationFile({ LOCALHARNESS_CONFIG: path });
    expect(windowMock.notifications[0]?.items).toEqual(["Create"]);
    await expect(stat(path)).rejects.toThrow();
    expect(windowMock.shownDocuments).toHaveLength(0);
  });

  it("creates it on Create, tells the view, and opens it", async () => {
    dir = await mkdtemp(join(tmpdir(), "lh-open-config-"));
    const path = join(dir, "sub", "config.yaml");
    windowMock.answer = () => "Create";
    let reloaded = 0;
    await openConfigurationFile({ LOCALHARNESS_CONFIG: path }, () => reloaded++);
    expect(await readFile(path, "utf8")).toBe(MINIMAL_CONFIG_YAML);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(reloaded).toBe(1);
    expect(windowMock.shownDocuments).toHaveLength(1);
  });

  it("opens an existing file with retired entries without asking or touching it", async () => {
    dir = await mkdtemp(join(tmpdir(), "lh-open-config-"));
    const path = join(dir, "config.yaml");
    const contents = [
      "defaultProfile: mine",
      "profiles:",
      "  mine:",
      "    model:",
      "      apiBase: http://127.0.0.1:8080/v1",
      "      maxOutputTokens: old",
      "    agent:",
      "      maxIdenticalCalls: old",
      "    editing:",
      "      maxReadFileChars: old",
      "",
    ].join("\n");
    await writeFile(path, contents, "utf8");
    await openConfigurationFile({ LOCALHARNESS_CONFIG: path });
    expect(windowMock.notifications).toHaveLength(0);
    expect(await readFile(path, "utf8")).toBe(contents);
    expect(windowMock.shownDocuments).toHaveLength(1);
  });
});
