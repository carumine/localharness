/**
 * The CLI host, driven as a user drives it: a real child process with a pipe.
 *
 * `node apps/cli/dist/main.js` is the shipped entry point, so this adapter
 * exercises argument parsing, config loading, startup recovery, the prompt
 * loop and the terminal renderer — none of which any unit test crosses. It
 * reads the same stdout a person reads, which is why the consent answer here
 * is literally the letter typed at `[confirm] ... [y/N]`.
 *
 * Two limits are declared rather than worked around:
 *   - the built tree is required; a missing dist is an error, never a skip;
 *   - Stop is Ctrl+C, a terminal signal. A pipe cannot deliver it and Windows
 *     has no portable way to send it to a child, so the CLI takes no part in
 *     the Stop scenario and says so instead of asserting something weaker.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostContract } from "./contract.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "apps", "cli", "dist", "main.js");
const INPUT_PROMPT = "You › ";

export const CLI = {
  name: "cli",
  consentStyle: "pre-execution",
  supports: new Set([
    "send",
    "consent",
    "profile",
    "recovery",
    "startupRecovery",
    "diagnostics",
  ]),

  /**
   * @param {import("../harness/environment.mjs").ScenarioEnvironment} environment
   * @param {{ profile?: string }} [options]
   */
  async start(environment, options = {}) {
    if (!existsSync(CLI_ENTRY)) {
      throw new Error(
        `${CLI_ENTRY} is missing: the contract suite runs the shipped CLI, so run "npm run build" first`,
      );
    }

    const child = spawn(
      process.execPath,
      [CLI_ENTRY, ...(options.profile ? ["--profile", options.profile] : [])],
      {
        cwd: environment.workspace,
        env: environment.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let output = "";
    let stderr = "";
    let consentDecision = "allow";
    let answeredPrompts = 0;
    let answeredPreviews = 0;
    let answeredWarnings = 0;
    let answeredSaves = 0;
    let sends = 0;
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      // Answer every confirmation exactly once, in arrival order. The prompt is
      // the CLI's real question, so matching its text is matching its contract.
      const prompts = countOccurrences(output, "Confirm › run ");
      while (answeredPrompts < prompts) {
        answeredPrompts += 1;
        child.stdin.write(consentDecision === "allow" ? "y\n" : "n\n");
      }
      // The private consultant's preview is approved only by typing "send".
      const previews = countOccurrences(output, "Confirm › send these");
      while (answeredPreviews < previews) {
        answeredPreviews += 1;
        child.stdin.write(consentDecision === "allow" ? "send\n" : "n\n");
      }
      // The blocking-warning modal has the same shape: a question, one letter.
      const warnings = countOccurrences(output, "Confirm › keep the change anyway?");
      while (answeredWarnings < warnings) {
        answeredWarnings += 1;
        // Refusing is the safe answer and the one the scenario asserts on: an
        // acknowledged warning is a human decision, never a default.
        child.stdin.write("n\n");
      }
      // The support report offers to save itself. Refusing is what the
      // scenario asserts on: the report has to exist on screen before any file
      // does, so the terminal text is the artifact under test.
      const saves = countOccurrences(output, "[diagnostics] save this report to ");
      while (answeredSaves < saves) {
        answeredSaves += 1;
        child.stdin.write("n\n");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    // The CLI prints its banner and then the first prompt; nothing may be typed
    // before the session exists, or the queue would replay it into the wrong loop.
    await waitForOutput(() => output.includes(INPUT_PROMPT), () => output + stderr, "the first prompt");

    return createHostContract({
      name: "cli",
      environment,
      uiEvents: [],
      setConsent(decision) {
        consentDecision = decision;
      },
      async submit(text) {
        sends += 1;
        child.stdin.write(`${text}\n`);
      },
      // The prompt is printed once per completed turn: banner + one per send.
      isIdle: () => countOccurrences(output, INPUT_PROMPT) > sends,
      async diagnostics() {
        const before = output.length;
        child.stdin.write("/diagnostics\n");
        await waitForOutput(
          () => output.slice(before).includes("[diagnostics] not saved"),
          () => output,
          "the CLI support report",
        );
        const text = output.slice(before);
        const cause = /^Cause: (\S+)$/m.exec(text)?.[1];
        const errors = /^Errors: (.*)$/m.exec(text)?.[1];
        return {
          cause,
          errorCodes: errors ? errors.split(", ") : [],
          text,
        };
      },
      async switchProfile(name) {
        const before = countOccurrences(output, INPUT_PROMPT);
        child.stdin.write(`/profile ${name}\n`);
        await waitForOutput(
          () => countOccurrences(output, INPUT_PROMPT) > before,
          () => output,
          `the CLI to switch to profile ${name}`,
        );
      },
      async close() {
        if (!exited) {
          child.stdin.write("/exit\n");
          child.stdin.end();
          await Promise.race([
            new Promise((resolve) => child.once("exit", resolve)),
            new Promise((resolve) => setTimeout(resolve, 10_000)),
          ]);
          if (!exited) child.kill();
        }
        // Kept for failure messages: the transcript says what happened, the
        // terminal says what the user saw while it happened.
        CLI.lastOutput = { stdout: output, stderr, prompts: answeredPrompts };
      },
    });
  },
};

function countOccurrences(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

async function waitForOutput(predicate, dump, description, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${description}. Terminal so far:\n${dump().slice(-2_000)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
