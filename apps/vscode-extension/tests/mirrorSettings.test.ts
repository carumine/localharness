/**
 * The mirror of a VS Code window: settings over the environment, both over the
 * mirror: section of config.yaml, and /status naming the layer that won.
 */

import { afterEach, describe, expect, it } from "vitest";
import { settingsMock } from "../src/test/vscodeStub.js";
import { mirrorConfig, mirrorEnv, mirrorOrigin } from "../src/chat/mirrorSettings.js";

const FILE = { url: "http://hub.example:8080", tokenFile: "~/.localharness/mirror.token", host: "desk", redact: true };

describe("mirror settings", () => {
  afterEach(() => {
    settingsMock.values = {};
  });

  it("take config.yaml when neither a setting nor a variable names the mirror", () => {
    expect(mirrorConfig({}, FILE)).toEqual({
      hubUrl: "http://hub.example:8080",
      tokenFile: "~/.localharness/mirror.token",
      host: "desk",
      redact: true,
    });
    expect(mirrorOrigin({}, FILE)).toBe("config.yaml");
    expect(mirrorConfig({}, undefined)).toEqual({ hubUrl: "", tokenFile: "", host: "", redact: false });
    expect(mirrorOrigin({}, undefined)).toBeUndefined();
  });

  it("let a variable win over the file, and a setting over both", () => {
    const env = { LOCALHARNESS_MIRROR_URL: "http://env.example" };
    expect(mirrorConfig(env, FILE).hubUrl).toBe("http://env.example");
    expect(mirrorOrigin(env, FILE)).toBe("LOCALHARNESS_MIRROR_URL");
    settingsMock.values = { "mirror.url": "http://setting.example", "mirror.host": "laptop" };
    expect(mirrorConfig(env, FILE)).toMatchObject({
      hubUrl: "http://setting.example",
      // Each key on its own: the token file still comes from the file.
      tokenFile: "~/.localharness/mirror.token",
      host: "laptop",
    });
    expect(mirrorOrigin(env, FILE)).toBe("setting localharness.mirror.url");
  });

  it("count redact as a setting only when the user wrote it", () => {
    expect(mirrorEnv({}, FILE).LOCALHARNESS_MIRROR_REDACT).toBe("on");
    settingsMock.values = { "mirror.redact": false };
    expect(mirrorEnv({}, FILE).LOCALHARNESS_MIRROR_REDACT).toBe("off");
    expect(mirrorConfig({ LOCALHARNESS_MIRROR_REDACT: "on" }, FILE).redact).toBe(false);
    settingsMock.values = { "mirror.redact": true };
    expect(mirrorConfig({}, { url: FILE.url, tokenFile: FILE.tokenFile }).redact).toBe(true);
  });
});
