/**
 * The checks that run INSIDE a real VS Code Extension Host, against the
 * extension installed from the VSIX.
 *
 * VS Code loads this module through `--extensionTestsPath` and calls `run()`.
 * It is deliberately dependency-free CommonJS: adding a test framework here
 * would put a second build between the artifact and its proof.
 *
 * What this file may check is bounded by what the editor's API can see. The
 * chat UI lives inside a webview, and no VS Code API can press a button in
 * one, so everything below is about the artifact and its host surface —
 * installation, activation, contributed commands, the sidebar view, crash
 * recovery and the endpoint the configured profile actually reaches. The
 * turn-level behaviour (consent, patches, Undo, Stop, handoff) is proven in
 * the contract suite, against the same composition, through the same webview
 * message protocol.
 *
 * KAT-TS-03: the harness launches this suite once per cold editor process.
 * Each launch measures one activation: the suite-side activate request and
 * resolution, and the extension-side activation and warmup timestamps the
 * installed artifact records on its `__kat` hooks. The single-run payload is
 * written to `LOCALHARNESS_E2E_KAT_RESULT`; the harness aggregates p50/p95
 * across the cold launches.
 */

const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const EXTENSION_ID = "localharness.localharness-vscode";

/** One recorded check; a failed one carries why. */
function check(results, name, condition, detail) {
  results.push({ name, ok: Boolean(condition), ...(detail ? { detail } : {}) });
}

async function waitFor(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Did the scripted provider record a probe? It writes a marker file for us. */
function probeSeen(marker) {
  return marker !== undefined && fs.existsSync(marker);
}

function memorySnapshot() {
  const memory = process.memoryUsage();
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
  };
}

exports.run = async function run() {
  const results = [];
  const resultPath = process.env.LOCALHARNESS_E2E_RESULT;
  const workspace = process.env.LOCALHARNESS_E2E_WORKSPACE ?? "";
  const probeMarker = process.env.LOCALHARNESS_E2E_PROBE_MARKER;
  const katResultPath = process.env.LOCALHARNESS_E2E_KAT_RESULT;

  // KAT-TS-03: one cold measurement per editor launch. Suite-side timestamps
  // observe the activate() request and resolution; the extension-side
  // timestamps come from the installed artifact's `__kat` hooks and are the
  // ground truth for how long activation took and when warmup settled, even
  // when onStartupFinished activated the extension before this suite could
  // request it.
  const kat = {
    runId: undefined,
    alreadyActiveAtRequest: undefined,
    timestamps: {
      suiteActivateRequest: undefined,
      suiteActivateResolve: undefined,
      activateStart: undefined,
      activateEnd: undefined,
      warmupStart: undefined,
      warmupEnd: undefined,
    },
    warmupError: undefined,
    probeSeen: false,
    recoveryOk: false,
    memoryBefore: undefined,
    memoryAfter: undefined,
    failure: undefined,
  };

  try {
    kat.memoryBefore = memorySnapshot();
    // 1. The installed artifact.
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    check(results, "the VSIX is installed", extension !== undefined);
    if (!extension) throw new Error(`${EXTENSION_ID} is not installed`);

    const installedUnder = path
      .resolve(extension.extensionPath)
      .startsWith(path.resolve(process.env.LOCALHARNESS_E2E_EXTENSIONS_DIR ?? ""));
    check(
      results,
      "the extension was loaded from the installed artifact",
      installedUnder,
      `extensionPath=${extension.extensionPath}`,
    );
    check(
      results,
      "the installed version is the one under test",
      extension.packageJSON.version === process.env.LOCALHARNESS_E2E_VERSION,
      `installed=${extension.packageJSON.version} expected=${process.env.LOCALHARNESS_E2E_VERSION}`,
    );

    // 2. Activation request and resolution, suite side.
    kat.alreadyActiveAtRequest = extension.isActive === true;
    kat.timestamps.suiteActivateRequest = Date.now();
    await extension.activate();
    kat.timestamps.suiteActivateResolve = Date.now();
    check(results, "the extension activates", extension.isActive);

    // 3. KAT-TS-03 hooks from the installed artifact.
    const katWarmup = extension.exports?.__katWarmup;
    const state = extension.exports?.__kat;
    kat.runId = state?.runId;
    kat.timestamps.activateStart = state?.activateStart;
    kat.timestamps.activateEnd = state?.activateEnd;
    kat.timestamps.warmupStart = state?.warmupStart;
    check(results, "__katWarmup is available", typeof katWarmup === "function");
    check(
      results,
      "activation start and end are recorded",
      typeof kat.timestamps.activateStart === "number" &&
        typeof kat.timestamps.activateEnd === "number",
      `activateStart=${kat.timestamps.activateStart} activateEnd=${kat.timestamps.activateEnd}`,
    );
    check(
      results,
      "warmup start is recorded",
      typeof kat.timestamps.warmupStart === "number",
      `warmupStart=${kat.timestamps.warmupStart}`,
    );

    // 4. Await the warmup settle. The hook never rejects (fail-open); a
    // failure is a recorded fact, not a thrown one.
    if (typeof katWarmup === "function") {
      await katWarmup();
    }
    kat.memoryAfter = memorySnapshot();
    kat.timestamps.warmupEnd = state?.warmupEnd;
    kat.warmupError = state?.warmupError;
    check(
      results,
      "warmup end is recorded",
      typeof kat.timestamps.warmupEnd === "number",
      `warmupEnd=${kat.timestamps.warmupEnd}`,
    );
    check(
      results,
      "warmup settled without error (fail-open observed)",
      kat.warmupError === undefined,
      kat.warmupError,
    );
    // 5. The non-blocking proof for this run: activation returned while the
    // warmup was still pending. Both stamps are extension-side, one clock.
    check(
      results,
      "activate resolved before warmup finished",
      typeof kat.timestamps.activateEnd === "number" &&
        typeof kat.timestamps.warmupEnd === "number" &&
        kat.timestamps.activateEnd < kat.timestamps.warmupEnd,
      `activateEnd=${kat.timestamps.activateEnd} warmupEnd=${kat.timestamps.warmupEnd} margin=${
        typeof kat.timestamps.activateEnd === "number" &&
        typeof kat.timestamps.warmupEnd === "number"
          ? kat.timestamps.warmupEnd - kat.timestamps.activateEnd
          : undefined
      }ms`,
    );

    // 6. Commands exist.
    const commands = await vscode.commands.getCommands(true);
    for (const id of ["localharness.openChat", "localharness.supportReport"]) {
      check(results, `command ${id} is contributed`, commands.includes(id));
    }

    // 7. Open chat -> the session probes the configured endpoint.
    await vscode.commands.executeCommand("localharness.openChat");
    await waitFor(
      () => probeSeen(probeMarker),
      30_000,
      "the chat session to probe the configured endpoint",
    );
    check(results, "the chat session reaches the configured endpoint", true);
    kat.probeSeen = true;

    // 8. Crash recovery.
    results.push({
      name: "workspace folder as the editor spells it",
      ok: true,
      detail: (vscode.workspace.workspaceFolders ?? [])
        .map((folder) => folder.uri.fsPath)
        .join(", "),
    });
    await waitFor(
      () => fs.existsSync(path.join(workspace, "added.txt")),
      30_000,
      "the interrupted publication to be recovered",
    );
    const keptOk = fs.readFileSync(path.join(workspace, "kept.txt"), "utf8") === "new kept\n";
    const addedOk = fs.readFileSync(path.join(workspace, "added.txt"), "utf8") === "brand new\n";
    kat.recoveryOk = keptOk && addedOk;
    check(
      results,
      "an interrupted publication is recovered at activation",
      keptOk && addedOk,
    );

  } catch (error) {
    kat.failure = String(error && error.message ? error.message : error);
    check(results, "the suite ran to the end", false, kat.failure);
  }

  if (katResultPath) {
    const katPayload = {
      schema: "kat-ts-03-run",
      version: process.env.LOCALHARNESS_E2E_VERSION,
      runId: kat.runId,
      alreadyActiveAtRequest: kat.alreadyActiveAtRequest,
      timestamps: kat.timestamps,
      warmupError: kat.warmupError,
      probeSeen: kat.probeSeen,
      recoveryOk: kat.recoveryOk,
      memoryBefore: kat.memoryBefore,
      memoryAfter: kat.memoryAfter,
      failure: kat.failure,
      finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(katResultPath, `${JSON.stringify(katPayload, null, 2)}\n`, "utf8");
  }

  if (resultPath) {
    fs.writeFileSync(resultPath, `${JSON.stringify({ results }, null, 2)}\n`, "utf8");
  }
  const failed = results.filter((entry) => !entry.ok);
  if (failed.length > 0) {
    throw new Error(
      `${failed.length} check(s) failed: ${failed.map((entry) => entry.name).join(", ")}`,
    );
  }
};
