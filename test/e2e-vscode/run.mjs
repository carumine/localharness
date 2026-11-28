#!/usr/bin/env node
/**
 * End-to-end proof on the artifact: install the VSIX into a real, isolated
 * VS Code and watch the installed extension work.
 *
 * The rule this harness exists to keep is one line long: **it installs the
 * package, it never imports the sources**. Everything the editor loads comes
 * from `localharness-vscode-<version>.vsix` — the same bytes a user would install
 * — placed in a private `--extensions-dir`, driven from a private
 * `--user-data-dir`, against a private HOME and a scripted endpoint on an
 * ephemeral port. Nothing here can touch the developer's editor, chats or
 * configuration.
 *
 *   node test/e2e-vscode/run.mjs [--code <path to the VS Code CLI>] [--download] [--keep] [--cold-runs N]
 *
 * The VS Code CLI is found from --code, then LOCALHARNESS_E2E_CODE, then PATH.
 * With `--download` the harness fetches the official stable archive into
 * `.tmp/` and uses that instead — which is how this runs where no editor is
 * installed (CI) or where the installed one cannot start (a pending update
 * holds the Windows installer mutex). When no editor can be reached at all the
 * run reports "not verified" and exits 2: a gate that did not run must never
 * be recorded as a gate that passed, nor as one the artifact failed.
 *
 * KAT-TS-03: the suite is launched `--cold-runs` times (default 5), each in
 * its own editor process with its own isolated home, user-data-dir and
 * extensions-dir, so every run activates the installed extension cold. Each
 * run records the activate request and resolution plus the warmup start, end
 * and error the installed artifact reports through its `__kat` hooks; this
 * harness aggregates the runs into `.tmp/kat-ts-03-<stamp>/kat-report.json`
 * with p50/p95. Telemetry is disabled for every launch and nothing is written
 * outside the ignored `.tmp/`.
 *
 * What runs inside the editor lives in suite/index.cjs, and what it may check
 * is bounded by the VS Code API: no API can press a button inside a webview,
 * so consent, patches, Undo and Stop are proven by the contract suite
 * against the same composition. This harness answers the question the contract
 * suite cannot: does the packaged artifact install, activate and work.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { say } from "../fake-provider/scripts.mjs";

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

const args = process.argv.slice(2);
const keep = args.includes("--keep");

/** Print a line that is safe to attach to a bug report or a CI artifact. */
const log = [];
function say_(message) {
  log.push(message);
  process.stdout.write(`${message}\n`);
}

/**
 * Personal paths are the only secret this harness handles: the endpoint is
 * loopback, the key is absent and the model is scripted. Redacting the home
 * directory and the run directory makes the log publishable as it is.
 */
function redact(text) {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  let out = String(text);
  if (home) out = out.split(home).join("<home>");
  return out.replace(/(api[-_]?key|authorization)\s*[:=]\s*\S+/gi, "$1: <redacted>");
}

function valueAfter(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** Where the VS Code command line is, or nothing. */
async function findCode() {
  const explicit = valueAfter("--code") ?? process.env.LOCALHARNESS_E2E_CODE;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const candidates =
    process.platform === "win32"
      ? ["code.cmd", "code"]
      : ["code", "codium"];
  for (const candidate of candidates) {
    try {
      const { stdout } = await run(
        process.platform === "win32" ? "where" : "which",
        [candidate],
      );
      const first = stdout.split(/\r?\n/).find((line) => line.trim() !== "");
      if (first) return first.trim();
    } catch {
      // Not on PATH; try the next name.
    }
  }
  return undefined;
}

/** Nearest-rank percentile over a small sample, like the other benches. */
function percentile(values, p) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summarize(values) {
  return {
    samples: values.length,
    min: percentile(values, 0),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: percentile(values, 100),
  };
}

function formatSummary(summary) {
  if (!summary || summary.samples === 0) return "no samples";
  return `samples=${summary.samples} min=${summary.min} p50=${summary.p50} p95=${summary.p95} max=${summary.max}`;
}

const MIB = 1024 * 1024;

function memoryDeltaSummary(entries, field) {
  const deltas = entries
    .map((entry) => {
      const before = entry.kat?.memoryBefore?.[field];
      const after = entry.kat?.memoryAfter?.[field];
      return typeof before === "number" && typeof after === "number"
        ? (after - before) / MIB
        : undefined;
    })
    .filter((value) => value !== undefined);
  return summarize(deltas);
}

async function main() {
  const manifest = JSON.parse(
    await readFile(join(REPO_ROOT, "apps", "vscode-extension", "package.json"), "utf8"),
  );
  const version = manifest.version;
  const vsix = join(
    REPO_ROOT,
    "apps",
    "vscode-extension",
    `localharness-vscode-${version}.vsix`,
  );
  if (!existsSync(vsix)) {
    say_(`NOT VERIFIED: ${vsix} does not exist.`);
    say_("Build the artifact first: npm run package -w localharness-vscode");
    return 2;
  }
  const vsixHash = createHash("sha256").update(await readFile(vsix)).digest("hex");

  const wantsDownload = args.includes("--download") || process.env.LOCALHARNESS_E2E_DOWNLOAD === "1";
  const code = wantsDownload ? await downloadEditor(say_) : await findCode();
  if (!code) {
    say_("NOT VERIFIED: no VS Code command line found.");
    say_("Pass --code <path>, set LOCALHARNESS_E2E_CODE, put `code` on PATH, or run with --download.");
    return 2;
  }
  const app = appBinaryFor(code);

  let vscodeVersion = "unknown";
  // The CLI wrapper is the reliable probe: the bare application binary does
  // not print its version to a pipe on every platform. A clean environment,
  // because with ELECTRON_RUN_AS_NODE leaked from a parent editor the binary
  // starts as plain Node and reports ITS version instead.
  const versionProbe = await runCode(code, ["--version"], editorSafeEnv(process.env), 30_000);
  if (versionProbe.code === 0 && versionProbe.output.trim() !== "") {
    vscodeVersion = versionProbe.output.trim().split(/\r?\n/)[0];
  }

  const coldRuns = Math.max(
    1,
    Number.parseInt(valueAfter("--cold-runs") ?? process.env.LOCALHARNESS_E2E_COLD_RUNS ?? "5", 10) || 5,
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportDir = join(REPO_ROOT, ".tmp", `kat-ts-03-${stamp}`);
  await mkdir(reportDir, { recursive: true });

  say_(`VS Code CLI: ${redact(code)}`);
  say_(`VS Code binary: ${redact(app)} (${vscodeVersion})`);
  say_(`artifact: localharness-vscode-${version}.vsix`);
  say_(`artifact sha256: ${vsixHash}`);
  say_(`report directory: ${redact(reportDir)}`);
  say_(
    `cold runs: ${coldRuns}, each in its own editor process with isolated home/user-data/extensions dirs`,
  );

  // The crash driver is built once from source; every cold run seeds its own
  // interrupted publication in its own workspace.
  const driver = await buildRecoveryDriver();

  // The endpoint the installed extension will talk to. By default a scripted
  // one — the editor is another process, so it is a real server on a real port
  // for it either way. With `--api-base` the artifact is pointed at a live
  // llama-server instead, which is what makes this run part of the live smoke:
  // same VSIX, same checks, a real model answering. One endpoint serves every
  // cold run; the probe marker moves with the run being measured.
  let activeProbeMarker;
  const liveApiBase = valueAfter("--api-base") ?? process.env.LOCALHARNESS_E2E_API_BASE;
  const liveModel = valueAfter("--model");
  const provider = liveApiBase
    ? undefined
    : await startFakeProvider({
        turns: [say("no change needed")],
        repeatLast: true,
        model: "e2e-model",
        onRequest: (request) => {
          const marker = activeProbeMarker;
          if (request.path === "/v1/models" && marker) {
            void writeFile(marker, "seen\n", "utf8").catch(() => undefined);
          }
        },
      });
  const apiBase = liveApiBase ?? provider.apiBase;
  say_(liveApiBase ? `live endpoint: ${apiBase}` : `scripted endpoint: ${apiBase}`);

  // Against a live server nobody records the probe for us, so the harness
  // watches the endpoint itself: the marker appears when the model the profile
  // names is being served, which is the same fact the scripted run observes.
  let watcher;
  if (liveApiBase) {
    watcher = setInterval(() => {
      const marker = activeProbeMarker;
      if (!marker) return;
      void fetch(`${apiBase}/models`, { signal: AbortSignal.timeout(3_000) })
        .then((response) => (response.ok ? writeFile(marker, "seen\n", "utf8") : undefined))
        .catch(() => undefined);
    }, 1_000);
  }

  const startedAt = new Date().toISOString();
  const runs = [];
  let editorBlocked;

  for (let i = 1; i <= coldRuns; i += 1) {
    // One private world per cold run, under the ignored .tmp/.
    const root = join(REPO_ROOT, ".tmp", `e2e-vscode-${stamp}-run${i}`);
    const userDataDir = join(root, "user-data");
    const extensionsDir = join(root, "extensions");
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    for (const directory of [userDataDir, extensionsDir, join(home, ".localharness"), workspace]) {
      await mkdir(directory, { recursive: true });
    }
    activeProbeMarker = join(root, "probe-seen");

    await writeFile(
      join(home, ".localharness", "config.yaml"),
      [
        "defaultProfile: e2e",
        "profiles:",
        "  e2e:",
        "    model:",
        `      apiBase: ${apiBase}`,
        `      model: ${liveModel ?? "e2e-model"}`,
        "      maxOutputTokens: 512",
        "    tools:",
        "      fileWritesPolicy: ask",
        "      terminalPolicy: deny",
        "",
      ].join("\n"),
      "utf8",
    );
    // A workspace left half-published by a killed process, so activation has a
    // real repair to perform before any session may touch the files.
    await writeFile(join(workspace, "kept.txt"), "old kept\n", "utf8");
    await seedInterruptedPatch(driver, workspace, home);

    const environment = {
      ...editorSafeEnv(process.env),
      HOME: home,
      USERPROFILE: home,
      LOCALHARNESS_CONFIG: join(home, ".localharness", "config.yaml"),
      LOCALHARNESS_PROFILE: "e2e",
      LOCALHARNESS_E2E_RESULT: join(root, "result.json"),
      LOCALHARNESS_E2E_EXTENSIONS_DIR: extensionsDir,
      LOCALHARNESS_E2E_WORKSPACE: workspace,
      LOCALHARNESS_E2E_VERSION: version,
      LOCALHARNESS_E2E_PROBE_MARKER: activeProbeMarker,
      LOCALHARNESS_E2E_KAT_RESULT: join(root, "kat-result.json"),
      LOCALHARNESS_KAT: "1",
    };

    // The `--flag=value` form, because the application binary parses its own
    // arguments Chromium-style and rejects the separated form outright.
    const isolation = [
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
    ];

    say_(`--- cold run ${i}/${coldRuns} — ${redact(root)}`);

    // Installing goes through the CLI wrapper, which does that job and waits.
    // The test run must not: on Windows `code.cmd` starts the editor detached
    // and returns 0 immediately, which would report a suite that never ran as a
    // suite that passed. So the Extension Host is launched from the application
    // binary itself.
    const install = await runCode(
      code,
      [...isolation, "--install-extension", vsix, "--force"],
      environment,
    );
    if (install.code !== 0) {
      say_(`FAIL  cold run ${i}: installing the VSIX exited with ${install.code}`);
      say_(redact(install.output.trim().split(/\r?\n/).slice(-5).join("\n")));
      await writeFile(join(root, "console.log"), redact(install.output), "utf8");
      runs.push({ run: i, root: redact(root), ok: false, failure: `install exited ${install.code}` });
      say_(`kept for inspection: ${redact(root)}`);
      continue;
    }

    const suite = await runCode(
      app,
      [
        ...isolation,
        // The measurement must not phone home: local observability only.
        "--disable-telemetry",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        // The test runner needs a development root. It is an empty extension on
        // purpose: LocalHarness itself must come from the installed VSIX, and
        // pointing this at its sources would defeat the whole harness.
        `--extensionDevelopmentPath=${join(HERE, "harness-extension")}`,
        `--extensionTestsPath=${join(HERE, "suite", "index.cjs")}`,
        workspace,
      ],
      environment,
      180_000,
    );

    // An editor that could not start at all did not fail the product. Say so,
    // and exit with the "not verified" code: a gate that did not run must never
    // be recorded as a gate that passed — nor as one the artifact failed.
    const blocked = editorRefusedToStart(suite.output);
    if (blocked) {
      editorBlocked = blocked;
      await writeFile(join(root, "console.log"), redact(suite.output), "utf8");
      break;
    }

    let result;
    try {
      result = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    } catch {
      result = undefined;
    }
    let katPayload;
    try {
      katPayload = JSON.parse(await readFile(join(root, "kat-result.json"), "utf8"));
    } catch {
      katPayload = undefined;
    }

    const failedChecks = result ? result.results.filter((entry) => !entry.ok) : [];
    const runOk =
      suite.code === 0 &&
      result !== undefined &&
      failedChecks.length === 0 &&
      katPayload !== undefined &&
      katPayload.failure === undefined;
    runs.push({
      run: i,
      root: redact(root),
      ok: runOk,
      suiteExitCode: suite.code,
      failedChecks: failedChecks.map((entry) => entry.name),
      kat: katPayload,
    });

    if (katPayload && katPayload.failure === undefined) {
      const t = katPayload.timestamps ?? {};
      const activateMs =
        typeof t.activateEnd === "number" && typeof t.activateStart === "number"
          ? t.activateEnd - t.activateStart
          : undefined;
      const warmupMs =
        typeof t.warmupEnd === "number" && typeof t.warmupStart === "number"
          ? t.warmupEnd - t.warmupStart
          : undefined;
      const marginMs =
        typeof t.warmupEnd === "number" && typeof t.activateEnd === "number"
          ? t.warmupEnd - t.activateEnd
          : undefined;
      say_(
        `run ${i}: activate=${activateMs}ms warmup=${warmupMs}ms non-blocking margin=${marginMs}ms${
          katPayload.alreadyActiveAtRequest ? " (auto-activated before the suite requested)" : ""
        }`,
      );
    }
    if (!runOk) {
      say_(
        `FAIL  cold run ${i}: exit=${suite.code} failedChecks=${failedChecks.length}${
          katPayload?.failure ? ` failure=${katPayload.failure}` : ""
        }`,
      );
      await writeFile(join(root, "console.log"), redact(suite.output), "utf8");
    }
    for (const entry of result?.results ?? []) {
      if (!entry.ok) {
        say_(`  FAIL  ${entry.name}${entry.detail ? ` — ${redact(String(entry.detail))}` : ""}`);
      }
    }

    // Keep the per-run evidence beside the aggregate report.
    if (katPayload) {
      await writeFile(
        join(reportDir, `run-${i}-kat.json`),
        `${JSON.stringify(katPayload, null, 2)}\n`,
        "utf8",
      );
    }
    if (result) {
      await writeFile(
        join(reportDir, `run-${i}-result.json`),
        `${JSON.stringify(result, null, 2)}\n`,
        "utf8",
      );
    }

    if (!keep && runOk) {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    } else {
      say_(`kept for inspection: ${redact(root)}`);
    }
  }

  clearInterval(watcher);

  if (editorBlocked) {
    say_(`NOT VERIFIED: the editor refused to start — ${editorBlocked}`);
    await writeFile(join(reportDir, "e2e.log"), `${log.map(redact).join("\n")}\n`, "utf8");
    await provider?.close();
    return 2;
  }

  // KAT-TS-03 aggregation: p50/p95 across the cold runs that produced timing.
  const timed = runs.filter(
    (entry) =>
      entry.kat &&
      entry.kat.failure === undefined &&
      typeof entry.kat.timestamps?.activateStart === "number" &&
      typeof entry.kat.timestamps?.activateEnd === "number" &&
      typeof entry.kat.timestamps?.warmupStart === "number" &&
      typeof entry.kat.timestamps?.warmupEnd === "number",
  );
  const activateMs = timed.map(
    (entry) => entry.kat.timestamps.activateEnd - entry.kat.timestamps.activateStart,
  );
  const activateApiMs = timed
    .filter(
      (entry) =>
        typeof entry.kat.timestamps.suiteActivateRequest === "number" &&
        typeof entry.kat.timestamps.suiteActivateResolve === "number",
    )
    .map(
      (entry) =>
        entry.kat.timestamps.suiteActivateResolve - entry.kat.timestamps.suiteActivateRequest,
    );
  const warmupMs = timed.map(
    (entry) => entry.kat.timestamps.warmupEnd - entry.kat.timestamps.warmupStart,
  );
  // The per-run proof that activate does not await warmup: activation
  // returned while the warmup was still pending, so the margin is positive.
  const nonBlockingMarginMs = timed.map(
    (entry) => entry.kat.timestamps.warmupEnd - entry.kat.timestamps.activateEnd,
  );
  const nonBlockingRuns = nonBlockingMarginMs.filter((margin) => margin > 0).length;
  const failedRuns = runs.filter((entry) => !entry.ok);
  const memoryDeltaMiB = Object.fromEntries(
    ["rss", "heapUsed", "external", "arrayBuffers"].map((field) => [
      field,
      memoryDeltaSummary(timed, field),
    ]),
  );

  const katReport = {
    schema: "kat-ts-03",
    version,
    vscodeVersion,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    chatRuntime: "legacy-typescript",
    vsix: `localharness-vscode-${version}.vsix`,
    vsixHash,
    startedAt,
    finishedAt: new Date().toISOString(),
    coldRunsRequested: coldRuns,
    coldRunsCompleted: runs.length,
    coldRunsTimed: timed.length,
    failedRuns: failedRuns.length,
    failures: failedRuns.map((entry) => ({
      run: entry.run,
      failure:
        entry.failure ??
        entry.kat?.failure ??
        `failed checks: ${entry.failedChecks.join(", ") || `suite exit ${entry.suiteExitCode}`}`,
    })),
    activateMs: summarize(activateMs),
    activateApiMs: summarize(activateApiMs),
    warmupMs: summarize(warmupMs),
    nonBlockingMarginMs: summarize(nonBlockingMarginMs),
    memoryDeltaMiB,
    activateDoesNotAwaitWarmup: timed.length > 0 && nonBlockingRuns === timed.length,
    nonBlockingRuns: `${nonBlockingRuns}/${timed.length}`,
    runs: runs.map((entry) => ({
      run: entry.run,
      ok: entry.ok,
      runId: entry.kat?.runId,
      alreadyActiveAtRequest: entry.kat?.alreadyActiveAtRequest,
      timestamps: entry.kat?.timestamps,
      warmupError: entry.kat?.warmupError,
      probeSeen: entry.kat?.probeSeen,
      recoveryOk: entry.kat?.recoveryOk,
      failure: entry.failure ?? entry.kat?.failure,
    })),
  };
  const reportPath = join(reportDir, "kat-report.json");
  await writeFile(reportPath, `${JSON.stringify(katReport, null, 2)}\n`, "utf8");

  say_("");
  say_("=== KAT-TS-03 timing report ===");
  say_(`VS Code ${vscodeVersion} | Node ${process.version} | ${process.platform}-${process.arch}`);
  say_(`VSIX localharness-vscode-${version}.vsix sha256=${vsixHash}`);
  say_(
    `cold runs: requested=${coldRuns} completed=${runs.length} timed=${timed.length} failed=${failedRuns.length}`,
  );
  say_(`activate (extension-side) ms: ${formatSummary(katReport.activateMs)}`);
  say_(`activate (suite request->resolve) ms: ${formatSummary(katReport.activateApiMs)}`);
  say_(`warmup ms: ${formatSummary(katReport.warmupMs)}`);
  say_(`non-blocking margin (warmupEnd - activateEnd) ms: ${formatSummary(katReport.nonBlockingMarginMs)}`);
  say_(`memory delta RSS MiB: ${formatSummary(katReport.memoryDeltaMiB.rss)}`);
  say_(`memory delta external MiB: ${formatSummary(katReport.memoryDeltaMiB.external)}`);
  say_(`memory delta arrayBuffers MiB: ${formatSummary(katReport.memoryDeltaMiB.arrayBuffers)}`);
  say_(
    katReport.activateDoesNotAwaitWarmup
      ? `activate does NOT await warmup: YES — in ${katReport.nonBlockingRuns} runs activation returned while warmup was still pending`
      : `activate does NOT await warmup: NO — only ${katReport.nonBlockingRuns} runs show activation returning before warmup end`,
  );
  for (const failure of katReport.failures) {
    say_(`  failed run ${failure.run}: ${failure.failure}`);
  }
  say_(`report: ${redact(reportPath)}`);
  say_("=== end KAT-TS-03 ===");
  say_("");

  const allOk = runs.length === coldRuns && failedRuns.length === 0 && timed.length === runs.length;
  say_(
    allOk
      ? "E2E: PASS — the packaged extension installs, activates and works in a real Extension Host, on every cold run"
      : `E2E: FAIL — ${failedRuns.length} of ${runs.length} cold run(s) failed`,
  );

  await writeFile(join(reportDir, "e2e.log"), `${log.map(redact).join("\n")}\n`, "utf8");
  say_(`log (redacted): ${redact(join(reportDir, "e2e.log"))}`);
  await provider?.close();
  return allOk ? 0 : 1;
}

/**
 * Fetch the official stable VS Code archive and return its CLI path.
 *
 * A downloaded editor is the only way this proof runs where none is installed
 * (CI) or where the installed one cannot start. It is cached under `.tmp/`,
 * which is ignored, so the download happens once per machine and version.
 */
async function downloadEditor(report) {
  const platform =
    process.platform === "win32"
      ? "win32-x64-archive"
      : process.platform === "darwin"
        ? process.arch === "arm64"
          ? "darwin-arm64"
          : "darwin"
        : "linux-x64";
  const meta = await (
    await fetch(`https://update.code.visualstudio.com/api/update/${platform}/stable/latest`)
  ).json();
  const root = join(REPO_ROOT, ".tmp", `vscode-${platform}-${meta.name}`);
  const cliPath =
    process.platform === "win32"
      ? join(root, "bin", "code.cmd")
      : process.platform === "darwin"
        ? join(root, "Visual Studio Code.app", "Contents", "Resources", "app", "bin", "code")
        : join(root, "bin", "code");
  if (existsSync(cliPath)) {
    report(`downloaded editor (cached): VS Code ${meta.name}`);
    return cliPath;
  }

  report(`downloading VS Code ${meta.name} (${platform})...`);
  await mkdir(root, { recursive: true });
  const archive = join(root, platform.includes("linux") ? "vscode.tar.gz" : "vscode.zip");
  const response = await fetch(meta.url, { redirect: "follow" });
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));

  if (archive.endsWith(".tar.gz")) {
    // The linux archive nests everything under VSCode-linux-x64/.
    await run("tar", ["-xzf", archive, "-C", root, "--strip-components=1"]);
  } else if (process.platform === "win32") {
    await run("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${root}' -Force`,
    ]);
  } else {
    await run("unzip", ["-q", archive, "-d", root]);
  }
  await rm(archive, { force: true });
  if (!existsSync(cliPath)) {
    throw new Error(`extracted archive has no CLI at ${cliPath}`);
  }
  return cliPath;
}

/**
 * Conditions under which the editor never reached the extension host, and the
 * run therefore says nothing about the artifact.
 */
function editorRefusedToStart(output) {
  if (/currently being updated/i.test(output)) {
    return "a VS Code update is in progress on this machine (Inno Setup mutex held); finish or restart the update and run again";
  }
  if (/bad option:/i.test(output)) {
    return "the binary started as plain Node and rejected the editor flags (ELECTRON_RUN_AS_NODE leaked into the environment)";
  }
  if (/Running as root/i.test(output)) {
    return "the editor refuses to run as root without the required process permissions";
  }
  if (/setuid_[a-z_]+|SUID process helper/i.test(output)) {
    return "Chromium's privileged process helper cannot start here; the editor did not reach the extension host";
  }
  return undefined;
}

/**
 * The environment a fresh editor must start from.
 *
 * When this harness is itself run from inside VS Code — an integrated
 * terminal, a task, an extension — the parent environment carries
 * `ELECTRON_RUN_AS_NODE` and a set of `VSCODE_*` handles that belong to THAT
 * editor. Inheriting them makes the new binary start as plain Node and reject
 * every editor flag ("bad option: --user-data-dir"), or quietly attach to the
 * running instance. Both look like a mysterious harness bug; neither is.
 */
function editorSafeEnv(env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "ELECTRON_RUN_AS_NODE") continue;
    if (key.startsWith("VSCODE_")) continue;
    if (key === "NODE_OPTIONS") continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * The application binary beside a CLI wrapper, if the usual layout holds.
 *
 * `.../Microsoft VS Code/bin/code.cmd` -> `.../Microsoft VS Code/Code.exe`
 * `/usr/share/code/bin/code`           -> `/usr/share/code/code`
 * `.../Contents/Resources/app/bin/code`-> `.../Contents/MacOS/Electron`
 *
 * A layout this does not recognise falls back to the wrapper: better a run
 * that reports honestly than a guess at somebody's install.
 */
function appBinaryFor(cli) {
  const bin = dirname(cli);
  const candidates =
    process.platform === "win32"
      ? [join(bin, "..", "Code.exe"), join(bin, "..", "Code - Insiders.exe"), join(bin, "..", "VSCodium.exe")]
      : process.platform === "darwin"
        ? [join(bin, "..", "..", "..", "MacOS", "Electron")]
        : [join(bin, "..", "code"), join(bin, "..", "codium")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  return cli;
}

/**
 * Run the VS Code CLI and collect its output.
 *
 * On Windows the CLI is `code.cmd`, which must run through `cmd.exe`. Invoke
 * that shell explicitly instead of `shell: true`: Node 22 deprecates the latter
 * when arguments are supplied because it silently concatenates them. Every
 * token remains a separate process argument — including a whole `--flag=<path>`
 * value — and values that cmd would expand before `code.cmd` sees them are
 * rejected.
 */
function runCode(code, argv, env, timeoutMs = 120_000) {
  // Only the .cmd wrapper needs cmd.exe; the .exe is started directly, which
  // is also what keeps its exit code meaningful.
  const windows = process.platform === "win32" && code.toLowerCase().endsWith(".cmd");
  const safeForCmd = (value) => {
    if (/["%\r\n]/u.test(value)) {
      throw new Error(`unsafe character in VS Code command argument: ${redact(value)}`);
    }
    return value;
  };
  const command = windows ? (process.env.ComSpec ?? "cmd.exe") : code;
  const commandArgs = windows
    ? ["/d", "/s", "/c", "call", ...[code, ...argv].map(safeForCmd)]
    : argv;
  return new Promise((resolvePromise) => {
    const child = spawn(command, commandArgs, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const timer = setTimeout(() => {
      output += "\n[harness] timed out; killing the editor\n";
      child.kill();
    }, timeoutMs);
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ code: exitCode ?? -1, output });
    });
  });
}

/**
 * Build the crash driver once, from source, so a stale dist cannot fake an
 * interrupted publication.
 */
async function buildRecoveryDriver() {
  const driverRoot = join(REPO_ROOT, ".tmp", "e2e-driver");
  await mkdir(driverRoot, { recursive: true });
  const driver = join(driverRoot, "driver.mjs");
  await build({
    entryPoints: [
      join(REPO_ROOT, "packages", "tools-node", "tests", "fixtures", "recoveryDriver.mts"),
    ],
    outfile: driver,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  return driver;
}

/**
 * Kill a real commit halfway through, the way a crash does: a child process
 * publishes the patch and is terminated by the operating system with no
 * chance to clean up.
 */
async function seedInterruptedPatch(driver, workspace, home) {
  const patch = JSON.stringify([
    { write: "kept.txt", content: "new kept\n" },
    { write: "added.txt", content: "brand new\n" },
  ]);
  const outcome = await run(
    process.execPath,
    [driver, workspace, patch, "after-publish", "0"],
    { env: { ...process.env, HOME: home, USERPROFILE: home } },
  ).then(
    () => "survived",
    () => "killed",
  );
  if (outcome !== "killed") {
    throw new Error("the crash driver survived: there is nothing to recover");
  }
}

process.exit(await main());
