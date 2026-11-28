/** Browser discovery on a fake filesystem, launch flags, and the sweep of dead profiles. */

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findBrowser,
  launchArguments,
  PROFILE_PREFIX,
  sweepStaleProfiles,
} from "../src/browser/cdp/launch.js";
import { OriginGuard } from "../src/browser/origins.js";

const only = (...present: string[]) => (path: string) => present.includes(path);

describe("findBrowser", () => {
  it("prefers browser.executable, expanding ~", () => {
    expect(
      findBrowser({ executable: "~/cft/chrome", home: "/home/u", platform: "linux", exists: only("/home/u/cft/chrome") }).path,
    ).toBe("/home/u/cft/chrome");
    expect(() => findBrowser({ executable: "/nope/chrome", platform: "linux", exists: only() })).toThrow(
      /browser\.executable points at \/nope\/chrome/,
    );
  });

  it("finds Edge before Chrome on Windows", () => {
    const env = { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF" };
    const edge = "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe";
    const chrome = "C:\\PF\\Google\\Chrome\\Application\\chrome.exe";
    expect(findBrowser({ platform: "win32", env, exists: only(chrome, edge) }).path).toBe(edge);
    expect(findBrowser({ platform: "win32", env, exists: only(chrome) }).path).toBe(chrome);
  });

  it("searches the PATH in order on Linux, then Playwright's Chromium", () => {
    const env = { PATH: "/usr/local/bin:/usr/bin" };
    expect(findBrowser({ platform: "linux", env, exists: only("/usr/bin/chromium", "/usr/bin/google-chrome") }).path).toBe(
      "/usr/bin/google-chrome",
    );
    const cached = "/home/u/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome";
    expect(
      findBrowser({
        platform: "linux",
        env,
        home: "/home/u",
        exists: only(cached),
        list: (dir) => (dir === "/home/u/.cache/ms-playwright" ? ["ffmpeg-1", "chromium-1100", "chromium-1200"] : []),
      }).path,
    ).toBe(cached);
  });

  it("names what it tried and the key to set when nothing is there", () => {
    let message = "";
    try {
      findBrowser({ platform: "linux", env: { PATH: "/usr/bin" }, home: "/home/u", exists: only(), list: () => [] });
    } catch (error) {
      expect((error as { code?: string }).code).toBe("BROWSER_NOT_FOUND");
      message = String(error);
    }
    expect(message).toMatch(/\/usr\/bin\/google-chrome-stable/);
    expect(message).toMatch(/browser\.executable/);
  });
});

describe("launchArguments", () => {
  const guard = new OriginGuard(["loopback"]);
  it("uses the pipe, a private profile, the resolver rules and headless only when asked", () => {
    const headless = launchArguments({ executable: "x", headless: true, guard }, "/tmp/p");
    expect(headless).toContain("--remote-debugging-pipe");
    expect(headless).toContain("--user-data-dir=/tmp/p");
    expect(headless).toContain("--headless=new");
    expect(headless).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]");
    expect(headless.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
    expect(launchArguments({ executable: "x", headless: false, guard }, "/tmp/p")).not.toContain("--headless=new");
  });
});

describe("sweepStaleProfiles", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("removes only our folders whose host pid is gone", async () => {
    root = await mkdtemp(join(tmpdir(), "lh-sweep-"));
    const dead = join(root, `${PROFILE_PREFIX}dead`);
    const alive = join(root, `${PROFILE_PREFIX}alive`);
    const fresh = join(root, `${PROFILE_PREFIX}fresh`);
    const other = join(root, "someone-else");
    for (const dir of [dead, alive, fresh, other]) await mkdir(dir);
    // A pid far above any default pid_max is never alive.
    await writeFile(join(dead, "localharness-owner.json"), JSON.stringify({ hostPid: 2 ** 30 }));
    await writeFile(join(alive, "localharness-owner.json"), JSON.stringify({ hostPid: process.ppid }));
    await writeFile(join(other, "localharness-owner.json"), JSON.stringify({ hostPid: 2 ** 30 }));
    expect(await sweepStaleProfiles(root)).toBe(1);
    expect((await readdir(root)).sort()).toEqual(
      [`${PROFILE_PREFIX}alive`, `${PROFILE_PREFIX}fresh`, "someone-else"].sort(),
    );
  });
});
