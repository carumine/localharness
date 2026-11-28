/**
 * The VS Code composition against a real model.
 *
 * The contract suite runs these same controls against a scripted endpoint, so
 * it can assert exact outcomes. Here a real `llama-server` answers, which makes
 * the model's *output* unpredictable and the host's *behaviour* the only thing
 * worth asserting: consent is asked before a change is kept, Undo restores what
 * was there, Stop ends the turn, and
 * carried into a new chat. Nothing below asserts that the model did a good job.
 *
 * It needs a server, so it is opt-in and skipped — loudly, with the reason —
 * when there is none:
 *
 *   $env:LOCALHARNESS_LIVE_API_BASE = "http://127.0.0.1:8080/v1"
 *   npm run test:live-vscode
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createEnvironment, waitFor, writeConfig } from "../contract/harness/environment.mjs";
import { VSCODE } from "../contract/hosts/vscode.mjs";

const API_BASE = process.env.LOCALHARNESS_LIVE_API_BASE;
const TURN_TIMEOUT_MS = 300_000;
/**
 * Wait for the GPU to come back down before asking it for another turn.
 *
 * Measured: on a laptop a continuous agentic session reaches the
 * launcher's 82 C guard in about a minute, and the guard — correctly — kills
 * the server. Every later test then fails for a reason that has nothing to do
 * with the code. The bench already knows this discipline: wait between tasks,
 * do not measure a thermally throttled machine. Set LOCALHARNESS_LIVE_COOL_C to
 * change the gate, or 0 to disable it on hardware that does not need it.
 */
const COOL_TO_C = Number(process.env.LOCALHARNESS_LIVE_COOL_C ?? 72);
const run = promisify(execFile);

const SEED = [
  "export function total(values) {",
  "  let sum = 0;",
  "  for (let index = 0; index < values.length; index += 1) {",
  "    sum += values[index];",
  "  }",
  "  return sum;",
  "}",
  "",
].join("\n");

describe.skipIf(!API_BASE)("VS Code composition, live model", () => {
  let environment;
  let host;

  beforeAll(async () => {
    environment = await createEnvironment({
      id: "live-vscode",
      files: { "src/total.js": SEED },
    });
    await writeConfig(environment, [
      {
        name: "alpha",
        apiBase: API_BASE,
        model: process.env.LOCALHARNESS_LIVE_MODEL ?? "local",
        // Reviewed writes: the host admits the edit and asks afterwards,
        // against the diff it actually produced.
        fileWritesPolicy: "ask",
        terminalPolicy: "deny",
      },
    ]);
    host = await VSCODE.start(environment, { profile: "alpha" });
  }, 120_000);

  afterAll(async () => {
    await host?.close();
    await environment?.cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await coolDown();
  }, 600_000);

  it("keeps a real edit the user accepts", async () => {
    host.setConsent("allow");
    await host.send(
      "In src/total.js add an exported function average(values) that returns the mean " +
        "of the values using total(values). Use edit_file, then stop.",
      TURN_TIMEOUT_MS,
    );

    const source = await readFile(join(environment.workspace, "src", "total.js"), "utf8");
    expect(source, "the accepted edit is not in the file").toContain("average");
    const events = await host.events();
    const kept = events.filter(
      (event) => event.type === "tool_call_finished" && event.outcome.status === "succeeded",
    );
    expect(kept.length, "no verified mutation was recorded").toBeGreaterThan(0);
    // The host verified it: success is a postcondition, not the model saying so.
    expect(kept.at(-1).outcome.verification).toBeDefined();
  }, TURN_TIMEOUT_MS);

  it("restores the file when the user undoes a real edit", async () => {
    const path = join(environment.workspace, "src", "total.js");
    const before = await readFile(path, "utf8");
    const seen = (await host.events()).length;
    host.setConsent("deny");
    await host.send(
      "Rename the total function to sum inside src/total.js with edit_file, then stop.",
      TURN_TIMEOUT_MS,
    );

    // "The file is unchanged" is also true when nothing happened at all — a
    // dead server would pass that. So the turn must show a mutation that was
    // produced and then taken back.
    const fresh = (await host.events()).slice(seen);
    const undone = fresh.find(
      (event) =>
        event.type === "tool_call_finished" &&
        (event.outcome.status === "cancelled" || event.outcome.status === "failed"),
    );
    expect(undone, "the model never proposed an edit to undo").toBeDefined();
    const after = await readFile(path, "utf8");
    expect(after, "Undo did not restore the file").toBe(before);
  }, TURN_TIMEOUT_MS);

  it("ends the turn when the user presses Stop mid-generation", async () => {
    const deltasBefore = host.uiEvents.filter((message) => message?.type === "delta").length;
    const seen = (await host.events()).length;
    host.setConsent("allow");
    await host.sendNoWait(
      "Spiega in modo molto dettagliato, passo per passo, come funziona un interprete " +
        "JavaScript, con esempi lunghi.",
    );
    // Stop is only meaningful against a generation that is actually running:
    // count only the tokens that arrived after this message was sent.
    await waitFor(
      "the live model to start answering this turn",
      () =>
        host.uiEvents.filter((message) => message?.type === "delta").length > deltasBefore,
      120_000,
    );
    await host.stop();
    await host.waitIdle(TURN_TIMEOUT_MS);

    const fresh = (await host.events()).slice(seen);
    const stop = fresh.findLast((event) => event.type === "turn_stopped");
    expect(stop?.reason, `expected cancelled, got ${stop?.reason}`).toBe("cancelled");
  }, TURN_TIMEOUT_MS);

});

/** Current GPU temperature, or undefined where nothing can report one. */
async function gpuTemperature() {
  try {
    const { stdout } = await run("nvidia-smi", [
      "--query-gpu=temperature.gpu",
      "--format=csv,noheader",
    ]);
    const value = Number(stdout.trim().split(/\r?\n/)[0]);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Hold until the GPU is cool enough to answer honestly, or say we gave up. */
async function coolDown(timeoutMs = 480_000) {
  if (COOL_TO_C <= 0) return;
  const deadline = Date.now() + timeoutMs;
  let temperature = await gpuTemperature();
  if (temperature === undefined) return; // No sensor: nothing to wait for.
  while (temperature > COOL_TO_C && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 5_000));
    temperature = await gpuTemperature();
  }
  process.stderr.write(`[thermal] starting the next live turn at ${temperature} C\n`);
}

// A skipped suite must never read as a passing one: say why, once, on stderr.
if (!API_BASE) {
  process.stderr.write(
    "live VS Code smoke skipped: set LOCALHARNESS_LIVE_API_BASE to a running llama-server\n",
  );
}
