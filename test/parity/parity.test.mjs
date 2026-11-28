/**
 * Do the CLI and the VS Code extension emit the same run contract?
 *
 * There was already a test with this name. It called one shared projection
 * function twice and compared the results, which proves the function is
 * deterministic and nothing about the two adapters — neither of which was in
 * the room. This one runs both: `localharness run` as a real child process, and
 * the extension's real `activate()` driven through the message protocol its
 * renderer speaks. Each writes a RunEventV1 JSONL of its own, and those two
 * files are what get compared.
 *
 * Where the hosts genuinely differ, the difference is declared below with the
 * reason it exists, and asserted on both sides. Normalizing a field away
 * without saying so is how a divergence becomes invisible; declaring it means
 * a change to either host breaks this test instead of passing quietly.
 */

import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalRunTranscript, parseRunJsonl } from "@localharness/protocol";
import {
  callTool,
  providerFailure,
  say,
  writeFile as writeFileCall,
} from "../fake-provider/scripts.mjs";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { createEnvironment, SENTINEL_SECRET, writeConfig } from "../contract/harness/environment.mjs";
import { VSCODE } from "../contract/hosts/vscode.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = join(REPO_ROOT, "apps", "cli", "dist", "main.js");

/**
 * Fields the two hosts are allowed to disagree about, and why.
 *
 * Each entry is checked, not skipped: the comparison blanks the field, and a
 * separate assertion pins what each host must put there. A host that changes
 * its answer fails here rather than slipping through a normalizer.
 */
const DECLARED_DIFFERENCES = [
  {
    field: "inputSource",
    cli: "file",
    vscode: "text",
    reason:
      "the headless runner is given a prompt file; the editor is given text a person typed",
  },
  {
    field: "approvalMode",
    cli: "deny",
    vscode: "policy",
    reason:
      "the headless runner can never ask, so it always declares deny; the editor declares what its policy and permission mode actually allow, which under this profile is policy",
  },
];

/**
 * Scenarios the two hosts cannot share, with the reason, so the gap is a
 * statement in the suite rather than an absence nobody notices.
 */
const DECLARED_EXCLUSIONS = {
  timeout:
    "--timeout-ms is a headless control; the editor has no wall-clock deadline for a turn, it has a Stop button",
  cancellation:
    "Stop is a webview message in the editor and a console signal in the CLI, which no test can portably deliver to a child process on Windows",
  rollback:
    "forcing a rollback requires making the journal replay fail, which is a tools-node fault-injection concern rather than an adapter one",
};

let provider;
let environment;

/** Everything a scenario needs the model to say, in order. */
function scriptFor(turns) {
  provider.rescript(turns);
}

async function runCli(name, turns, profile = "alpha", extraArgs = []) {
  scriptFor(turns);
  const promptPath = join(environment.home, `${name}.prompt.txt`);
  await writeFile(promptPath, PROMPT, "utf8");
  const transcript = join(environment.home, `${name}.cli.jsonl`);
  const child = spawn(
    process.execPath,
    [
      CLI,
      "run",
      "--profile",
      profile,
      "--input",
      promptPath,
      "--format",
      "jsonl",
      "--transcript",
      transcript,
      ...extraArgs,
    ],
    {
      cwd: environment.workspace,
      env: environment.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderrText += chunk; });
  const exit = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit(signal === null ? code : 99));
  });
  const events = parseRunJsonl(await readFile(transcript, "utf8"));
  return { events, exit, stderr: stderrText };
}

/**
 * Drive the real extension for one turn and read the run file it wrote.
 *
 * The file is found by scanning the run directory rather than by asking the
 * session for a path: the point is that an outside reader can locate a run's
 * contract, which is only true if the path comes from the run itself.
 */
async function runVsCode(turns, profile = "alpha") {
  scriptFor(turns);
  const runsDirectory = join(environment.home, ".localharness", "runs");
  await rm(runsDirectory, { recursive: true, force: true }).catch(() => undefined);
  const host = await VSCODE.start(environment, { profile });
  try {
    await host.send(PROMPT);
  } finally {
    await host.close();
  }
  const files = await readdir(runsDirectory).catch(() => []);
  expect(files, "the editor wrote no run contract at all").toHaveLength(1);
  const events = parseRunJsonl(await readFile(join(runsDirectory, files[0]), "utf8"));
  return { events };
}

/**
 * Host-authored prose: the same decision, explained in the words that host
 * has to explain it in.
 *
 * Both entries are capabilities the host matrix already states, showing up
 * here as text. The CLI admits a write because the policy allows it; VS Code
 * admits the same write because it will review the diff afterwards
 * (`consent_prompt` / `review_accept_undo`). The CLI composes its tools with
 * auto-commit on and says so in the verification detail; VS Code does not
 * (`verified_mutation_commit`).
 *
 * They are normalized for the structural comparison and asserted separately,
 * so a host that changes what it does — not merely how it words it — fails.
 */
const HOST_PROSE = {
  cli: {
    policyReason: /fileWritesPolicy/u,
    verificationDetail: /no host commit|host commit/u,
  },
  vscode: {
    policyReason: /review/u,
    verificationDetail: /postconditions match$/u,
  },
};

/** Replaced before comparing: the words differ, the decision must not. */
const PROSE_PLACEHOLDER = "<host prose>";

/**
 * The tools where the two hosts word themselves differently — the ones that
 * write. A read-only admission says the same thing in both, and is left alone
 * so that a divergence there would still be caught.
 */
const MUTATING_TOOLS = new Set(["rename_symbol", "write_file", "edit_file", "delete_file"]);

/** Which tool each call proposed, so prose can be scoped to the ones that write. */
function toolsByCall(events) {
  return new Map(
    events
      .filter((event) => event.type === "tool_proposed")
      .map((event) => [event.callId, event.tool]),
  );
}

function withoutProse(event, tools) {
  const mutating = MUTATING_TOOLS.has(tools.get(event.callId) ?? "");
  if (event.type === "tool_policy" && mutating) {
    return { ...event, reason: PROSE_PLACEHOLDER };
  }
  if (event.type === "mutation_verified") return { ...event, detail: PROSE_PLACEHOLDER };
  if (event.type === "tool_finished" && event.outcome.status === "succeeded" && mutating) {
    return {
      ...event,
      outcome: {
        ...event.outcome,
        verification: { ...event.outcome.verification, details: PROSE_PLACEHOLDER },
      },
    };
  }
  return event;
}

function assertHostProse(events, expected, host) {
  const tools = toolsByCall(events);
  for (const event of events) {
    const mutating = MUTATING_TOOLS.has(tools.get(event.callId) ?? "");
    if (event.type === "tool_policy" && event.ruling === "allowed" && mutating) {
      expect(event.reason, `${host} should explain why it admitted the write`).toMatch(
        expected.policyReason,
      );
    }
    if (event.type === "mutation_verified" && event.status === "success") {
      expect(event.detail, `${host} should say what it verified`).toMatch(
        expected.verificationDetail,
      );
    }
  }
}

/**
 * The canonical form with the declared differences set to one agreed value.
 *
 * They are normalized to a value the contract accepts rather than to a
 * placeholder, so the stream still validates on the way through — a
 * normalizer that made a transcript unparseable would be checking its own
 * output instead of the hosts'. What each host really put there is pinned by
 * `assertDeclaredDifferences`, so nothing is lost by the substitution.
 */
function comparable(events) {
  const agreed = Object.fromEntries(
    DECLARED_DIFFERENCES.map(({ field, cli }) => [field, cli]),
  );
  const tools = toolsByCall(events);
  return canonicalRunTranscript(
    events.map((event) => {
      if (event.type === "run_started") return { ...event, ...agreed };
      return withoutProse(event, tools);
    }),
  );
}

/**
 * `overrides` lets a scenario state a different expected pair — a locked
 * profile makes both hosts declare deny — without loosening the assertion.
 * Every declared field is still pinned to an exact value on both sides.
 */
function assertDeclaredDifferences(cliEvents, vscodeEvents, overrides = {}) {
  const cliStart = cliEvents[0];
  const vscodeStart = vscodeEvents[0];
  for (const declared of DECLARED_DIFFERENCES) {
    const { field, reason } = declared;
    const { cli, vscode } = overrides[field] ?? declared;
    expect(cliStart[field], `CLI ${field}: ${reason}`).toBe(cli);
    expect(vscodeStart[field], `VS Code ${field}: ${reason}`).toBe(vscode);
  }
}

const PROMPT = "do what I asked you";

beforeAll(async () => {
  provider = await startFakeProvider({ turns: [say("pronto")], port: 0 });
  environment = await createEnvironment({ id: "parity", profile: "alpha" });
  await writeConfig(environment, [
    {
      name: "alpha",
      apiBase: provider.apiBase,
      fileWritesPolicy: "allow",
      terminalPolicy: "deny",
    },
    // The reasoning record switched on: both hosts must emit the same
    // reasoning events, masked the same way.
    {
      name: "reasoned",
      apiBase: provider.apiBase,
      fileWritesPolicy: "allow",
      terminalPolicy: "deny",
      transcripts: { reasoning: true },
    },
    // Everything refused, so both hosts have to fail closed the same way.
    {
      name: "locked",
      apiBase: provider.apiBase,
      fileWritesPolicy: "deny",
      terminalPolicy: "deny",
    },
  ]);
  await resetWorkspace();
}, 60_000);

afterAll(async () => {
  await provider?.close().catch(() => undefined);
  await environment?.cleanup?.().catch(() => undefined);
});

describe("CLI and VS Code emit the same run contract", () => {
  for (const [name, reason] of Object.entries(DECLARED_EXCLUSIONS)) {
    it.skip(`${name} — excluded: ${reason}`, () => {});
  }

  const scenarios = [
    {
      name: "a plain answer with no tools",
      turns: () => [say("here is the answer")],
    },
    {
      name: "two consecutive read-only tools",
      turns: () => [
        callTool("read_file", { path: "alpha.txt" }),
        callTool("read_file", { path: "beta.txt" }),
        say("read both"),
      ],
    },
    {
      name: "an allowed and verified patch",
      turns: () => [
        writeFileCall("new.txt", ["line"]),
        say("scritto"),
      ],
    },
    {
      name: "a provider error",
      turns: () => [providerFailure(500, "the endpoint fell over")],
    },
    {
      name: "several generations before the answer",
      turns: () => [
        callTool("read_file", { path: "alpha.txt" }),
        say("first part"),
      ],
    },
    {
      name: "a write refused by policy",
      profile: "locked",
      // Under `locked` both hosts declare deny, so the run_started fields
      // agree here where they differ elsewhere.
      approvalMode: { cli: "deny", vscode: "deny" },
      turns: () => [
        writeFileCall("forbidden.txt", ["line"]),
        say("non posso"),
      ],
    },
    {
      name: "reasoning streamed under a profile that does not record it",
      turns: () => [
        callTool("read_file", { path: "alpha.txt" }, { reasoning: "read alpha" }),
        say("alpha", { reasoning: "done" }),
      ],
      check(events) {
        expect(events.some((event) => event.type === "reasoning")).toBe(false);
      },
    },
    {
      name: "reasoning recorded, masked, beside the tool calls",
      profile: "reasoned",
      turns: () => [
        callTool("read_file", { path: "alpha.txt" }, {
          reasoning: `I read alpha.txt first. token: abcdefgh12345678, key ${SENTINEL_SECRET}`,
        }),
        say("alpha it is", { reasoning: "alpha.txt says alpha; I answer." }),
      ],
      check(events) {
        const records = events.filter((event) => event.type === "reasoning");
        expect(records.map((event) => event.generationId)).toEqual(["generation-1", "generation-2"]);
        expect(records[0].text).toBe("I read alpha.txt first. token: <redacted>, key <redacted>");
        expect(records[0].redactions).toBe(2);
        const proposal = events.find((event) => event.type === "tool_proposed");
        expect(proposal.generationId).toBe(records[0].generationId);
        const answer = events.find((event) => event.type === "message" && event.role === "assistant");
        expect(answer.generationId).toBe("generation-2");
      },
    },
    {
      name: "a tool that fails on its own terms",
      turns: () => [
        callTool("read_file", { path: "non-esiste.txt" }),
        say("non l'ho trovato"),
      ],
    },
  ];

  for (const scenario of scenarios) {
    it(
      scenario.name,
      async () => {
        const profile = scenario.profile ?? "alpha";
        const cli = await runCli(
          scenario.name.replaceAll(/\W+/gu, "-"),
          scenario.turns(),
          profile,
        );
        // Each host starts from the same workspace content: a patch scenario
        // must not find the file the other host just wrote.
        await resetWorkspace();
        const vscode = await runVsCode(scenario.turns(), profile);

        // Each stream stands on its own before they are compared: a pair of
        // identically broken transcripts would otherwise look like agreement.
        expect(() => parseRunJsonl(toJsonl(cli.events))).not.toThrow();
        expect(() => parseRunJsonl(toJsonl(vscode.events))).not.toThrow();

        assertDeclaredDifferences(
          cli.events,
          vscode.events,
          scenario.approvalMode ? { approvalMode: scenario.approvalMode } : {},
        );
        // Both hosts learn the endpoint's context window. The headless runner
        // used to leave it undefined, and that gap was declared here until the
        // context handoff made `localharness run` probe n_ctx as well; it is
        // now compared like any other field, and pinned positive on both sides
        // so two missing values cannot pass as agreement.
        for (const events of [cli.events, vscode.events]) {
          for (const event of events.filter((entry) => entry.type === "generation_metrics")) {
            expect(event.metrics.contextSize).toBeGreaterThan(0);
          }
        }
        assertHostProse(cli.events, HOST_PROSE.cli, "the CLI");
        assertHostProse(vscode.events, HOST_PROSE.vscode, "VS Code");
        expect(comparable(vscode.events)).toBe(comparable(cli.events));
        scenario.check?.(cli.events);
        scenario.check?.(vscode.events);
      },
      120_000,
    );
  }
});

function toJsonl(events) {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

async function resetWorkspace() {
  await rm(environment.workspace, { recursive: true, force: true });
  await mkdir(environment.workspace, { recursive: true });
  await writeFile(join(environment.workspace, "alpha.txt"), "alpha\n", "utf8");
  await writeFile(join(environment.workspace, "beta.txt"), "beta\n", "utf8");
}
