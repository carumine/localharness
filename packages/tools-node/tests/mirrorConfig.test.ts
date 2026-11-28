/**
 * The mirror read from config.yaml: the file under the environment, which a
 * CLI flag or a VS Code setting has already filled; `~` in a token path.
 */

import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expandHomePath,
  MIRROR_HOST_ENV,
  MIRROR_REDACT_ENV,
  MIRROR_TOKEN_FILE_ENV,
  MIRROR_URL_ENV,
  mirrorEnvWithConfig,
  mirrorSettingsFromEnv,
  readMirrorTokenFile,
} from "../src/mirror/mirrorTarget.js";

const TOKEN = "a".repeat(32);

describe("mirrorEnvWithConfig", () => {
  const config = { url: "http://hub.example:8080", tokenFile: "~/t", host: "laptop", redact: true };

  it("fills what the environment leaves unset", () => {
    expect(mirrorEnvWithConfig({ PATH: "/bin" }, config)).toEqual({
      PATH: "/bin",
      [MIRROR_URL_ENV]: "http://hub.example:8080",
      [MIRROR_TOKEN_FILE_ENV]: "~/t",
      [MIRROR_HOST_ENV]: "laptop",
      [MIRROR_REDACT_ENV]: "on",
    });
  });

  it("never replaces a variable that is set, one key at a time", () => {
    const env = { [MIRROR_URL_ENV]: "http://other.example", [MIRROR_REDACT_ENV]: "off", [MIRROR_HOST_ENV]: " " };
    expect(mirrorEnvWithConfig(env, config)).toEqual({
      [MIRROR_URL_ENV]: "http://other.example",
      [MIRROR_TOKEN_FILE_ENV]: "~/t",
      // Blank counts as unset, as it does for the readers.
      [MIRROR_HOST_ENV]: "laptop",
      [MIRROR_REDACT_ENV]: "off",
    });
  });

  it("leaves the environment alone without a section", () => {
    const env = { PATH: "/bin" };
    expect(mirrorEnvWithConfig(env, undefined)).toBe(env);
    expect(mirrorEnvWithConfig(env, { redact: false })).toEqual({ PATH: "/bin", [MIRROR_REDACT_ENV]: "off" });
  });
});

describe("token path with ~", () => {
  const savedHome = process.env.HOME;
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  it("expands ~ and ~/ only", () => {
    expect(expandHomePath("~", "/home/me")).toBe("/home/me");
    expect(expandHomePath("~/a/b", "/home/me")).toBe(join("/home/me", "a/b"));
    expect(expandHomePath("/abs/~/x", "/home/me")).toBe("/abs/~/x");
    expect(expandHomePath("~other/x", "/home/me")).toBe("~other/x");
  });

  it.skipIf(process.platform === "win32")("reads a token file written as ~/…, from config.yaml to the session", async () => {
    const home = await mkdtemp(join(tmpdir(), "localharness-home-"));
    await writeFile(join(home, "mirror.token"), `${TOKEN}\n`, "utf8");
    await chmod(join(home, "mirror.token"), 0o600);
    process.env.HOME = home;
    expect(await readMirrorTokenFile("~/mirror.token")).toBe(TOKEN);
    const settings = await mirrorSettingsFromEnv(
      mirrorEnvWithConfig({}, { url: "http://hub.example:8080/", tokenFile: "~/mirror.token", host: "laptop" }),
      "local",
    );
    expect(settings).toEqual({ hubUrl: "http://hub.example:8080", token: TOKEN, host: "laptop", redact: false, profile: "local" });
  });
});
