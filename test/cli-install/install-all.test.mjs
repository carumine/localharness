import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertCliDirectorySafe,
  assertStandaloneNodeLicense,
  codeCliCandidates,
  exitCodeFor,
  formatSummary,
  INSTALL_ORDER,
  locateArtifact,
  nextStepMessage,
  parseInstallAllArgs,
  parseSurfaceList,
  pickNewest,
  productContext,
  resolveSurfaces,
  vendoredNodeVersions,
} from "../../scripts/install-all.mjs";

const WINDOWS_ENV = {
  LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local",
  USERPROFILE: "C:\\Users\\Ada",
  ProgramFiles: "C:\\Program Files",
};

test("parses install:all options strictly", () => {
  assert.deepEqual(parseInstallAllArgs([]), {
    build: true,
    modifyPath: true,
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseInstallAllArgs(["--only", "CLI, vscode", "--skip-build", "--no-path"]), {
    build: false,
    modifyPath: false,
    dryRun: false,
    help: false,
    only: ["cli", "vscode"],
  });
  assert.equal(parseInstallAllArgs(["--help"]).help, true);
  assert.throws(() => parseInstallAllArgs(["--al"]), /unknown option --al/u);
  assert.throws(() => parseInstallAllArgs(["--retired-option"]), /retired options are no longer available/u);
  assert.throws(() => parseInstallAllArgs(["--only"]), /requires a value/u);
  assert.throws(() => parseInstallAllArgs(["--install-dir", "--no-path"]), /requires a value/u);
});

test("rejects a surface it does not know instead of installing everything", () => {
  assert.deepEqual(parseSurfaceList("cli,cli"), ["cli"]);
  assert.throws(() => parseSurfaceList("cl"), /unknown surface "cl"/u);
  assert.throws(() => parseSurfaceList("cl"), /retired surfaces are no longer available/u);
  assert.throws(() => parseSurfaceList(" , "), /at least one of/u);
});

test("refuses to replace an older application without a CLI manifest", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "localharness-existing-"));
  try {
    await writeFile(join(root, "Uninstall LocalHarness.exe"), "legacy", "utf8");
    assert.throws(
      () => assertCliDirectorySafe(root),
      /existing LocalHarness application[\s\S]*will not be removed/u,
    );
    await writeFile(join(root, "localharness-standalone.manifest.json"), "{}", "utf8");
    assert.doesNotThrow(() => assertCliDirectorySafe(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves only the CLI and extension, in their install order", () => {
  assert.deepEqual(resolveSurfaces({}), INSTALL_ORDER);
  assert.deepEqual(INSTALL_ORDER, ["cli", "vscode"]);
  assert.deepEqual(resolveSurfaces({ only: ["vscode"] }), ["vscode"]);
  assert.deepEqual(resolveSurfaces({ only: ["cli"] }), ["cli"]);
});

test("picks the newest artifact that matches, and only that one", () => {
  const files = [
    { name: "localharness-vscode-0.1.0.vsix", mtimeMs: 10 },
    { name: "localharness-vscode-0.2.0.vsix", mtimeMs: 30 },
    { name: "localharness-vscode-0.2.0.vsix.sig", mtimeMs: 40 },
    { name: "README.md", mtimeMs: 50 },
  ];
  assert.equal(pickNewest(files, /^localharness-vscode-.+\.vsix$/u), "localharness-vscode-0.2.0.vsix");
});

test("reads the artifact names from the manifests that define them", () => {
  const context = productContext();
  assert.equal(context.extensionId, "localharness.localharness-vscode");
  assert.match(context.vsixName, context.vsixPattern);
  assert.equal(context.version, "0.1.0");
});

test("looks for the VS Code CLI on PATH before the well-known locations", () => {
  const windows = codeCliCandidates({
    platform: "win32",
    env: WINDOWS_ENV,
    pathValue: "C:\\Tools\\bin",
  });
  assert.equal(windows[0], "C:\\Tools\\bin\\code.cmd");
  assert.ok(windows.includes("C:\\Users\\Ada\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd"));
  assert.ok(windows.includes("C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd"));

  // Neither case injects a separator: the target platform decides it, so both
  // run the same way on a Windows workstation and on Linux CI.
  const linux = codeCliCandidates({
    platform: "linux",
    env: {},
    pathValue: "/usr/bin:/snap/bin",
  });
  assert.deepEqual(linux, ["/usr/bin/code", "/snap/bin/code"]);
});

test("reports a surface it could not install as not installed, and fails", () => {
  const installed = [
    { surface: "cli", status: "installed", detail: "localharness" },
  ];
  assert.equal(exitCodeFor(installed), 0);

  const partial = [
    ...installed,
    { surface: "vscode", status: "not installed", detail: "code CLI not found" },
  ];
  assert.equal(exitCodeFor(partial), 1);
  const summary = formatSummary(partial);
  assert.match(summary, /NOT INSTALLED -> code CLI not found/u);
  assert.match(summary, /cli\s*: installed/u);
  assert.ok(!/vscode\s*: installed/u.test(summary));
});

test("reads the allowed Node versions from legal/, not from a list in code", async () => {
  const versions = vendoredNodeVersions();
  // Whatever legal/ holds today, the list is exactly those files and nothing
  // else: vendoring a new license is the only step a future bump needs.
  assert.ok(versions.length > 0);
  assert.ok(versions.every((version) => /^\d+\.\d+\.\d+$/u.test(version)));
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "localharness-legal-"));
  try {
    await writeFile(join(root, "NODE-9.9.9-LICENSE"), "x", "utf8");
    await writeFile(join(root, "NODE-8.8.8-LICENSE"), "x", "utf8");
    await writeFile(join(root, "README.md"), "x", "utf8");
    assert.deepEqual(vendoredNodeVersions(root), ["8.8.8", "9.9.9"]);
    assert.deepEqual(vendoredNodeVersions(join(root, "absent")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to build the standalone CLI on a Node without a vendored license", () => {
  // The refusal is the point: it must arrive before the build, not after it.
  assert.throws(
    () => assertStandaloneNodeLicense({
      installable: ["cli", "vscode"],
      build: true,
      nodeVersion: "20.0.0",
      licenses: ["24.13.0", "24.19.0"],
    }),
    /no license for Node 20\.0\.0[\s\S]*24\.13\.0, 24\.19\.0[\s\S]*npm run build && node apps\/cli\/dist\/main\.js/u,
  );
  assert.doesNotThrow(() => assertStandaloneNodeLicense({
    installable: ["cli"],
    build: true,
    nodeVersion: "24.19.0",
    licenses: ["24.13.0", "24.19.0"],
  }));
  // --skip-build runs no standalone build, so the running Node is irrelevant;
  // a vscode-only install never touches the standalone executable either.
  assert.doesNotThrow(() => assertStandaloneNodeLicense({
    installable: ["cli"],
    build: false,
    nodeVersion: "20.0.0",
    licenses: ["24.19.0"],
  }));
  assert.doesNotThrow(() => assertStandaloneNodeLicense({
    installable: ["vscode"],
    build: true,
    nodeVersion: "20.0.0",
    licenses: ["24.19.0"],
  }));
});

test("the closing hint names only what was installed", () => {
  const installed = (surface) => ({ surface, status: "installed", detail: "ok" });
  assert.equal(
    nextStepMessage({ results: [installed("cli")] }),
    "\nNext: open a new terminal and run `localharness` inside your project.\n",
  );
  assert.equal(
    nextStepMessage({ results: [installed("cli"), installed("vscode")] }),
    "\nNext: open a new terminal and run `localharness` inside your project;"
    + " restart VS Code to load the extension.\n",
  );
  // Nothing installed (an all-failing run) prints no hint at all.
  assert.equal(
    nextStepMessage({
      results: [{ surface: "cli", status: "not installed", detail: "no" }],
    }),
    "",
  );
});

test("locates an artifact by its expected name before falling back", async () => {
  const { mkdtemp, writeFile, rm, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "localharness-artifacts-"));
  try {
    await mkdir(join(root, "empty"), { recursive: true });
    assert.equal(
      locateArtifact({
        directory: join(root, "empty"),
        expectedName: "localharness-vscode-0.1.0.vsix",
        pattern: /^localharness-vscode-.+\.vsix$/u,
      }),
      undefined,
    );
    await writeFile(join(root, "empty", "localharness-vscode-9.9.9.vsix"), "vsix", "utf8");
    assert.equal(
      locateArtifact({
        directory: join(root, "empty"),
        expectedName: "localharness-vscode-0.1.0.vsix",
        pattern: /^localharness-vscode-.+\.vsix$/u,
      }),
      join(root, "empty", "localharness-vscode-9.9.9.vsix"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
