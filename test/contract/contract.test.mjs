/**
 * The contract suite: every scenario, against every host that has the control
 * it needs.
 *
 * This file owns no expectations. It builds the world a scenario declares,
 * hands it to one host adapter, drives it and then evaluates the scenario's own
 * postconditions against the transcript and the workspace. A host that is
 * excluded from a scenario is reported with its reason in the test name, so the
 * matrix can be read from the runner output without opening the source.
 *
 * Requires a built tree: the CLI arm runs `apps/cli/dist/main.js`, the shipped
 * entry point. A missing build fails loudly rather than skipping.
 */

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { journalDirectory } from "@localharness/tools-node";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { createEnvironment, waitFor, withHome, writeConfig } from "./harness/environment.mjs";
import { CLI } from "./hosts/cli.mjs";
import { VSCODE } from "./hosts/vscode.mjs";
import { WEB } from "./hosts/web.mjs";
import { SCENARIOS } from "./scenarios.mjs";

// Desktop embeds the Web adapter, so the contract runs once for that shared
// host plus the independently composed CLI and VS Code adapters.
const HOSTS = [CLI, WEB, VSCODE];
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DRIVER_ROOT = join(REPO_ROOT, "test", "contract", ".driver");
const run = promisify(execFile);

/** The plan the killed process was publishing when it died. */
const CRASH_PATCH = JSON.stringify([
  { write: "kept.txt", content: "new kept\n" },
  { write: "added.txt", content: "brand new\n" },
]);

let driver;

beforeAll(async () => {
  // Bundled from source, like the recovery unit tests: a stale dist must not
  // be able to make this pass.
  await mkdir(DRIVER_ROOT, { recursive: true });
  driver = join(DRIVER_ROOT, "driver.mjs");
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
}, 120_000);

afterAll(async () => {
  await rm(DRIVER_ROOT, { recursive: true, force: true });
});

for (const scenario of SCENARIOS) {
  describe(`${scenario.id} — ${scenario.title}`, () => {
    for (const host of HOSTS) {
      const applies = scenario.hosts.includes(host.name);
      const reason = scenario.excluded?.[host.name];
      if (!applies) {
        // Declared, not skipped in silence: the reason is the test name.
        it.skip(`${host.name}: not applicable — ${reason ?? "no reason declared"}`, () => {});
        continue;
      }

      it(
        `${host.name}`,
        async () => {
          await runScenario(scenario, host);
        },
        120_000,
      );
    }
  });
}

async function runScenario(scenario, host) {
  const providers = [];
  const environment = await createEnvironment({
    id: `${scenario.id}-${host.name}`,
    files: scenario.files ?? {},
  });

  let handle;
  try {
    const provider = await startFakeProvider({
      turns: scenario.turns ? scenario.turns() : [],
      repeatLast: scenario.repeatLast === true,
      model: "alpha-model",
    });
    providers.push(provider);
    let secondProvider;
    if (scenario.providers === 2) {
      secondProvider = await startFakeProvider({
        turns: scenario.secondTurns ? scenario.secondTurns() : [],
        repeatLast: scenario.repeatLast === true,
        model: "beta-model",
      });
      providers.push(secondProvider);
    }

    // The config could only be written once the endpoints had ports.
    await writeConfig(environment, profileSpecs(scenario, providers));

    if (scenario.crashBeforeStart) await crashMidPatch(environment);

    handle = await host.start(environment, { profile: "alpha" });
    if (scenario.consent) handle.setConsent(scenario.consent);

    await scenario.drive(handle, {
      provider,
      secondProvider,
      environment,
      waitFor,
    });

    // Persisted writes are asynchronous and a scenario reads the file, not a
    // buffer: a host reports the turn finished as soon as it stops working,
    // while the last events are still on their way to disk. So wait for the
    // turn to have ended AND for the file to go quiet — reading one event too
    // early is how this suite would start failing at random.
    await waitForSettledTranscript(handle);

    const chats = await handle.transcripts();
    const failures = [];
    await scenario.expect({
      events: chats.at(-1).events,
      allEvents: chats.flatMap((chat) => chat.events),
      chats,
      host,
      workspace: environment.workspace,
      environment,
      provider,
      secondProvider,
      readWorkspaceFile,
      journalsLeft: (workspace) => journalsLeft(environment.home, workspace),
      assert: (condition, message) => {
        if (!condition) failures.push(message);
      },
    });
    expect(failures, `${scenario.id} on ${host.name}`).toEqual([]);
  } finally {
    await handle?.close().catch(() => undefined);
    for (const provider of providers) await provider.close().catch(() => undefined);
    await environment.cleanup().catch(() => undefined);
  }
}

/**
 * Wait until every turn this scenario ran has reached the transcript.
 *
 * "Reached" means two things: a turn has actually ended (`turn_stopped` is the
 * host's own record of how), and no further event has landed for a moment, so
 * the tail of the file is the tail of the session.
 */
async function waitForSettledTranscript(handle, quietMs = 250) {
  let previous = -1;
  let quietSince = 0;
  await waitFor("the transcript to settle", async () => {
    const chats = await handle.transcripts();
    const events = chats.flatMap((chat) => chat.events);
    if (!events.some((event) => event.type === "turn_stopped")) return false;
    if (events.length !== previous) {
      previous = events.length;
      quietSince = Date.now();
      return false;
    }
    return Date.now() - quietSince >= quietMs;
  });
}

/** The profile catalog this scenario needs, one entry per scripted endpoint. */
function profileSpecs(scenario, providers) {
  const fileWritesPolicy = scenario.fileWritesPolicy ?? "ask";
  const terminalPolicy = scenario.terminalPolicy ?? "deny";
  const names = ["alpha", "beta"];
  return providers.map((provider, index) => ({
    name: names[index],
    apiBase: provider.apiBase,
    model: `${names[index]}-model`,
    fileWritesPolicy,
    terminalPolicy,
    ...(scenario.agent ? { agent: scenario.agent } : {}),
    ...(scenario.transcripts ? { transcripts: scenario.transcripts } : {}),
    ...(scenario.toolsYaml ? { toolsYaml: scenario.toolsYaml } : {}),
    ...(scenario.profileYaml ? { extraYaml: scenario.profileYaml } : {}),
  }));
}

/**
 * Leave the workspace exactly as a hard kill leaves it: a child process runs
 * the real commit and is terminated by the operating system mid-publication,
 * with no chance to clean up.
 */
async function crashMidPatch(environment) {
  const { writeFile } = await import("node:fs/promises");
  const workspace = environment.workspace;
  await writeFile(join(workspace, "kept.txt"), "old kept\n", "utf8");
  // Killed after the first file of the publication landed: the workspace is
  // genuinely half-written and only the journal knows the rest. The child runs
  // under the scenario's HOME, because that is where the journal it writes has
  // to be for the host to find it.
  const outcome = await run(
    process.execPath,
    [driver, workspace, CRASH_PATCH, "after-publish", "0"],
    { env: environment.env },
  ).then(
    () => "survived",
    () => "killed",
  );
  if (outcome !== "killed") {
    throw new Error("the crash driver survived: the scenario would prove nothing");
  }
  const pending = await journalsLeft(environment.home, workspace);
  if (pending.length === 0) {
    throw new Error("the crash left no journal: there is nothing for the host to recover");
  }
}

async function readWorkspaceFile(workspace, relative) {
  try {
    return await readFile(join(workspace, relative), "utf8");
  } catch {
    return undefined;
  }
}

async function journalsLeft(home, workspace) {
  const directory = withHome(home, () => journalDirectory(workspace));
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
}
