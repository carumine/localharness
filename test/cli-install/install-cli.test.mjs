import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  defaultInstallLayout,
  ensureLinuxPath,
  installStandalonePackage,
  parseInstallArgs,
  validateStandalonePackage,
  writeLinuxLauncher,
} from "../../scripts/install-cli.mjs";

const roots = [];

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "localharness-install-test-"));
  roots.push(root);
  return root;
}

async function fakePackage(root, platform) {
  const source = join(root, "source");
  await mkdir(join(source, "syntax-wasm"), { recursive: true });
  const executable = join(source, platform === "win32" ? "localharness.exe" : "localharness");
  await writeFile(executable, "standalone", "utf8");
  if (platform !== "win32") await chmod(executable, 0o755);
  await writeFile(join(source, "syntax-wasm", "web-tree-sitter.wasm"), "wasm", "utf8");
  await writeFile(join(source, "localharness-standalone.manifest.json"), "{}\n", "utf8");
  await writeFile(join(source, "LOCALHARNESS-LICENSE"), "license\n", "utf8");
  await writeFile(join(source, "NODE-LICENSE"), "node license\n", "utf8");
  await writeFile(join(source, "THIRD_PARTY_NOTICES.md"), "notices\n", "utf8");
  return source;
}

test("uses per-user defaults on Windows and Linux", () => {
  assert.deepEqual(
    defaultInstallLayout({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local" },
      homeDirectory: "C:\\Users\\Ada",
    }),
    {
      platform: "win32",
      installDirectory: "C:\\Users\\Ada\\AppData\\Local\\Programs\\LocalHarness",
      commandDirectory: "C:\\Users\\Ada\\AppData\\Local\\Programs\\LocalHarness",
      executableName: "localharness.exe",
    },
  );
  const linux = defaultInstallLayout({
    platform: "linux",
    env: {},
    homeDirectory: "/home/ada",
  });
  assert.equal(linux.installDirectory, "/home/ada/.local/share/localharness");
  assert.equal(linux.commandDirectory, "/home/ada/.local/bin");
  assert.equal(linux.executableName, "localharness");
});

test("parses overrides strictly", () => {
  assert.deepEqual(parseInstallArgs(["--install-dir", "custom", "--no-path"]), {
    modifyPath: false,
    help: false,
    installDirectory: "custom",
  });
  assert.throws(() => parseInstallArgs(["--instal-dir", "custom"]), /unknown option/u);
  assert.throws(() => parseInstallArgs(["--source"]), /requires a directory/u);
});

test("installs a complete package and replaces stale files", async () => {
  const root = await temporaryRoot();
  const source = await fakePackage(root, "linux");
  const destination = join(root, "installed");
  await mkdir(destination);
  await writeFile(join(destination, "stale.txt"), "old", "utf8");

  const result = installStandalonePackage({
    sourceDirectory: source,
    installDirectory: destination,
    platform: "linux",
  });
  assert.equal(await readFile(result.executable, "utf8"), "standalone");
  await assert.rejects(readFile(join(destination, "stale.txt"), "utf8"));
  assert.equal(await readFile(join(destination, "syntax-wasm", "web-tree-sitter.wasm"), "utf8"), "wasm");
});

test("rejects an incomplete package before replacing an installation", async () => {
  const root = await temporaryRoot();
  const source = join(root, "incomplete");
  await mkdir(source);
  await writeFile(join(source, "localharness"), "standalone", "utf8");
  assert.throws(() => validateStandalonePackage(source, "linux"), /Tree-sitter runtime/u);
});

test("rejects a standalone runtime without its Node license", async () => {
  const root = await temporaryRoot();
  const source = await fakePackage(root, "linux");
  await rm(join(source, "NODE-LICENSE"));
  assert.throws(
    () => validateStandalonePackage(source, "linux"),
    /Node runtime license/u,
  );
});

test("creates a Linux launcher and an idempotent shell PATH block", async () => {
  const root = await temporaryRoot();
  const installDirectory = join(root, "share", "localharness with spaces");
  const binDirectory = join(root, ".local", "bin");
  await mkdir(installDirectory, { recursive: true });
  const launcher = writeLinuxLauncher(installDirectory, binDirectory);
  const launcherText = await readFile(launcher, "utf8");
  assert.match(launcherText, /Installed by LocalHarness CLI/u);
  assert.match(launcherText, /localharness with spaces/u);
  assert.match(launcherText, /"\$@"/u);

  const homeDirectory = join(root, "home");
  const first = ensureLinuxPath({
    binDirectory,
    homeDirectory,
    shell: "/bin/bash",
    currentPath: "/usr/bin",
  });
  const second = ensureLinuxPath({
    binDirectory,
    homeDirectory,
    shell: "/bin/bash",
    currentPath: "/usr/bin",
  });
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  const profile = await readFile(join(homeDirectory, ".bashrc"), "utf8");
  assert.equal(profile.split("# >>> LocalHarness CLI >>>").length - 1, 1);
  assert.match(profile, /\.local[\\/]bin/u);
});
