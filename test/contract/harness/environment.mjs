/**
 * The isolated world one contract scenario runs in.
 *
 * Three things have to be private to a scenario or the suite measures the
 * developer's machine instead of LocalHarness: the config catalog, the
 * transcripts directory (`~/.localharness/transcripts`, i.e. HOME) and the
 * workspace. All three are created here under the test temp root and handed to
 * every host the same way, because a host that reads a different config is not
 * running the same scenario.
 *
 * Nothing here knows what a scenario asserts. It writes a world and hands back
 * the paths.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * @typedef {object} ProfileSpec
 * @property {string} name
 * @property {string} apiBase
 * @property {string} [model]
 * @property {"allow"|"ask"|"deny"} [fileWritesPolicy]
 * @property {"allow"|"ask"|"deny"} [terminalPolicy]
 * @property {{ stopAfterRepeatedFailure?: number,
 *   stagnation?: { maxFailedCallsSinceMutation?: number } }} [agent]
 * @property {{ reasoning?: boolean, reasoningMaxBytes?: number }} [transcripts]
 */

/**
 * @typedef {object} ScenarioEnvironment
 * @property {string} home Fake HOME: transcripts and config live under it.
 * @property {string} workspace
 * @property {string} configPath
 * @property {string} transcriptsDir
 * @property {NodeJS.ProcessEnv} env Variables every host must run with.
 * @property {() => Promise<void>} cleanup
 */

/**
 * Create one scenario world.
 *
 * The config is written separately, by `writeConfig`: the endpoints only learn
 * their ephemeral ports once they are listening, so the catalog cannot be
 * written before them.
 *
 * @param {object} options
 * @param {string} options.id Scenario id, only for readable directory names.
 * @param {Record<string, string>} [options.files] Workspace seed files.
 * @param {string} [options.profile] Profile every host must start under.
 * @returns {Promise<ScenarioEnvironment>}
 */
/**
 * A credential every host of a scenario runs with.
 *
 * Nothing needs it — the scripted endpoint accepts any request — and that is
 * the point: it sits in the environment of all three hosts so that anything
 * they publish (a support report, a log, a diagnostic) can be searched for it.
 * A host that leaked it would be caught rather than trusted.
 */
export const SENTINEL_SECRET = "sk-contract-sentinel-0d1e2f3a4b5c";

export async function createEnvironment({ id, files = {}, profile = "alpha" }) {
  const root = await mkdtemp(join(tmpdir(), `localharness-contract-${id}-`));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(workspace, { recursive: true });

  for (const [relative, content] of Object.entries(files)) {
    const target = join(workspace, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content, "utf8");
  }

  const configPath = join(home, ".localharness", "config.yaml");

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALHARNESS_CONFIG: configPath,
    LOCALHARNESS_WORKSPACE: workspace,
    // A profile is chosen explicitly by every host adapter; leaving an
    // inherited value here would silently pick another model.
    LOCALHARNESS_PROFILE: profile,
    LOCALHARNESS_API_KEY: SENTINEL_SECRET,
    // The private consultant's key variable: a value that is no key. The
    // scenario refuses every preview, and its base URL is a closed local port.
    LH_CONTRACT_CONSULT_KEY: "contract-consult-key-not-real",
  };

  return {
    home,
    workspace,
    configPath,
    transcriptsDir: join(home, ".localharness", "transcripts"),
    env,
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

/**
 * Write the catalog every host of this scenario will load.
 *
 * @param {ScenarioEnvironment} environment
 * @param {ProfileSpec[]} profiles At least one; the first is the default.
 */
export async function writeConfig(environment, profiles) {
  const lines = [`defaultProfile: ${profiles[0].name}`, "profiles:"];
  for (const profile of profiles) {
    lines.push(
      `  ${profile.name}:`,
      "    model:",
      `      apiBase: ${profile.apiBase}`,
      `      model: ${profile.model ?? "fake-model"}`,
      "      maxOutputTokens: 512",
      "    tools:",
      `      fileWritesPolicy: ${profile.fileWritesPolicy ?? "ask"}`,
      `      terminalPolicy: ${profile.terminalPolicy ?? "deny"}`,
      ...(profile.toolsYaml ?? []).map((line) => `      ${line}`),
      "    agent:",
      // The scripted provider answers instantly, so a host that ignored a stop
      // would spin as fast as the socket allows; a small allowance for the
      // same call turns that into a fast, readable failure instead of a hung
      // suite.
      "      maxIdenticalCalls: 6",
    );
    if (profile.agent?.stopAfterRepeatedFailure !== undefined) {
      lines.push(
        `      stopAfterRepeatedFailure: ${profile.agent.stopAfterRepeatedFailure}`,
      );
    }
    if (profile.agent?.stagnation?.maxFailedCallsSinceMutation !== undefined) {
      lines.push(
        "      stagnation:",
        `        maxFailedCallsSinceMutation: ${profile.agent.stagnation.maxFailedCallsSinceMutation}`,
      );
    }
    if (profile.transcripts?.reasoning !== undefined) {
      lines.push(
        "    transcripts:",
        "      maxTotalBytes: 67108864",
        `      reasoning: ${profile.transcripts.reasoning}`,
      );
      if (profile.transcripts.reasoningMaxBytes !== undefined) {
        lines.push(`      reasoningMaxBytes: ${profile.transcripts.reasoningMaxBytes}`);
      }
    }
    for (const line of profile.extraYaml ?? []) lines.push(`    ${line}`);
  }
  lines.push("");
  await writeFile(environment.configPath, lines.join("\n"), "utf8");
}

/**
 * Every transcript event the scenario produced, in file order.
 *
 * The JSONL is the authority: it is what an audit reads, what a resumed chat
 * replays and what the benchmark scores. A host that renders something it did
 * not persist has not done the thing.
 *
 * @param {string} transcriptPath
 */
export async function readTranscript(transcriptPath) {
  const text = await readFile(transcriptPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** The transcripts a scenario produced, newest last. */
export async function listTranscripts(transcriptsDir) {
  try {
    const names = (await readdir(transcriptsDir)).filter((name) => name.endsWith(".jsonl"));
    return names.sort().map((name) => join(transcriptsDir, name));
  } catch {
    return [];
  }
}

/**
 * Run `fn` as if HOME were the scenario's.
 *
 * Per-user state — transcripts, patch journals — is resolved from `homedir()`
 * at call time, so a test that inspects it has to stand where the host stood.
 * Reimplementing the path rule here instead would let the suite keep agreeing
 * with itself after the product moved the directory.
 *
 * @template T
 * @param {string} home
 * @param {() => T} fn
 * @returns {T}
 */
export function withHome(home, fn) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Poll until `predicate` holds, or fail with the caller's description. */
export async function waitFor(description, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
