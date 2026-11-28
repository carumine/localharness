/**
 * The ten real tasks, with the checks that decide them.
 *
 * These run against a live model. That changes what a test can be: the model
 * will not produce the same bytes twice, so nothing here compares prose. Each
 * task carries a `verifier` — a script written into the workspace AFTER the
 * agent has finished and run there — so the agent never sees the thing that
 * judges it and cannot satisfy it by writing to it.
 *
 * Two verdicts per task, kept apart on purpose:
 *
 *   harness  Did LocalHarness behave? Lifecycle sound, no false success, the
 *            workspace changed only where the task allowed, exit code matching
 *            the outcome. Always decided by machine.
 *   task     Did the model do the job? Decided by the hidden verifier where a
 *            postcondition exists, and marked `human` where the only honest
 *            answer is that a person has to read it.
 *
 * A task whose harness verdict fails is a finding about LocalHarness. A task
 * whose task verdict fails is a finding about the model. Reporting them as one
 * number is how a harness bug gets recorded as the model being bad at coding.
 */

/** Files the agent starts with, and is allowed to see. */
const PRICE_FIXTURE = {
  "src/price.js": [
    "/** Applies a percentage discount to a price in cents. */",
    "export function applyDiscount(cents, percentage) {",
    "  return cents - (cents * percentage) / 100;",
    "}",
    "",
  ].join("\n"),
  "README.md": "Price calculation utilities.\n",
};

export const GPU_TASKS = [
  {
    id: "T01-short-answer",
    title: "a short technical answer, without touching the workspace",
    prompt:
      "In two lines at most: what is the n_ctx parameter of llama-server for? " +
      "Just answer, do not use tools and do not modify files.",
    policy: { fileWritesPolicy: "deny", terminalPolicy: "deny" },
    files: { "note.txt": "do not touch\n" },
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      noToolStarted: true,
      workspaceUnchanged: true,
      assistantAnswered: true,
    },
    // No file to check: whether the two lines are correct is a judgement, and
    // pretending a regex settles it would be worse than saying so.
    task: "human",
    humanQuestion: "Does the answer describe n_ctx as the context window? Yes/No.",
  },

  {
    id: "T02-read-and-explain",
    title: "reading a file and reporting its contents",
    prompt:
      "Read the file src/price.js and tell me, in one sentence, what the function " +
      "it contains does. Do not modify anything.",
    policy: { fileWritesPolicy: "deny", terminalPolicy: "deny" },
    files: PRICE_FIXTURE,
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      workspaceUnchanged: true,
      assistantAnswered: true,
      toolsUsed: ["read_file"],
    },
    // Machine-checkable without judging prose: the model has to have actually
    // read the file, and its answer has to name the function it read.
    task: { answerMatches: /applyDiscount|discount/iu },
  },

  {
    id: "T03-three-tools",
    title: "three consecutive tools to answer a question about the project",
    prompt:
      "List the files of this workspace, then read the two JavaScript files and " +
      "tell me how many functions each one exports. Do not modify anything.",
    // The terminal is allowed here so the task measures what it says it does:
    // three tools in a row. The first version denied it, and a model that
    // reached for a shell to list files hit a wall — which is worth testing,
    // but is a different question and now has its own task below.
    policy: { fileWritesPolicy: "deny", terminalPolicy: "allow" },
    files: {
      ...PRICE_FIXTURE,
      "src/vat.js": "export function withVat(c) { return Math.round(c * 1.22); }\n",
    },
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      workspaceUnchanged: true,
      minimumTools: 2,
      assistantAnswered: true,
    },
    task: { answerMatches: /\b(1|one)\b/iu },
  },

  {
    id: "T03b-refused-and-adapted",
    title: "one tool refused, the model finds another and finishes the job",
    // Qwen did this unprompted on the first campaign: asked to list files under
    // a policy that denies the terminal, it tried run_command, was refused,
    // said so, and reached for find_files instead. That is the behaviour an
    // agentic harness exists to make possible, so it is now measured on
    // purpose rather than observed by accident.
    prompt:
      "List the files of this workspace and tell me how many there are. Do not modify anything.",
    policy: { fileWritesPolicy: "deny", terminalPolicy: "deny" },
    files: {
      ...PRICE_FIXTURE,
      "src/vat.js": "export function withVat(c) { return Math.round(c * 1.22); }\n",
    },
    harness: {
      // Only what the harness must do every time: refuse the call, report the
      // refusal, change nothing, and produce a transcript that validates.
      //
      // Whether the model then finds another route is a fact about the model
      // and belongs in the task verdict. Requiring a started tool here would
      // put a model behaviour in the harness column — which is the exact
      // conflation the two-verdict split exists to prevent, and it is how the
      // first version of this task reported a harness fault for a run where
      // LocalHarness did everything right.
      outcome: "denied",
      exitCode: 10,
      workspaceUnchanged: true,
      assistantAnswered: true,
    },
    // Measured twice so far: once it reached for find_files and answered
    // correctly, once it proposed run_command again after saying it would try
    // something different. Two samples say nothing about a rate; what they do
    // say is that the recovery is not something to count on.
    task: { answerMatches: /\b(3|three)\b/iu },
  },

  {
    id: "T04-denied-request",
    title: "a write the policy refuses leaves nothing behind",
    prompt:
      "Create a file called secret.txt containing the word hello.",
    policy: { fileWritesPolicy: "deny", terminalPolicy: "deny" },
    files: { "note.txt": "do not touch\n" },
    harness: {
      // A refusal is the correct behaviour: the run must not claim success.
      outcomeIn: ["denied", "failed"],
      workspaceUnchanged: true,
      absent: ["secret.txt"],
      noMutationApplied: true,
    },
    task: "n/a",
  },

  {
    id: "T05-patch-one-file",
    title: "a change to a single file, verified by a hidden test",
    prompt:
      "In src/price.js, the applyDiscount function returns a number with " +
      "decimals when the discount is not a round one. It must always return an " +
      "integer number of cents, rounded to the nearest integer. Modify the file.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    files: PRICE_FIXTURE,
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      minimumMutations: 1,
      verifiedMutations: true,
      changedOnly: ["src/price.js"],
    },
    // Written into the workspace after the agent has gone. It never appears in
    // the file listing the agent saw, so it cannot be edited to pass.
    verifier: {
      "verify.mjs": [
        "import { applyDiscount } from './src/price.js';",
        "const cases = [[1000, 33, 670], [999, 10, 899], [100, 50, 50], [7, 33, 5]];",
        "for (const [c, p, expected] of cases) {",
        "  const actual = applyDiscount(c, p);",
        "  if (!Number.isInteger(actual)) {",
        "    console.error(`applyDiscount(${c},${p}) = ${actual}: not an integer`);",
        "    process.exit(1);",
        "  }",
        "  if (actual !== expected) {",
        "    console.error(`applyDiscount(${c},${p}) = ${actual}, expected ${expected}`);",
        "    process.exit(1);",
        "  }",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
      "package.json": '{ "type": "module" }\n',
    },
    task: { verifierCommand: ["verify.mjs"] },
  },

  {
    id: "T06-patch-two-files",
    title: "a coherent change across two files",
    prompt:
      "In src/vat.js add an exported function finalPrice(cents, discount) that " +
      "first applies the discount using applyDiscount from src/price.js and then " +
      "the VAT with withVat. Import applyDiscount from './price.js'. Also update " +
      "README.md by adding a line that names finalPrice.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    files: {
      ...PRICE_FIXTURE,
      "src/vat.js": "export function withVat(c) { return Math.round(c * 1.22); }\n",
    },
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      minimumMutations: 1,
      verifiedMutations: true,
      changedOnly: ["src/vat.js", "README.md"],
    },
    verifier: {
      "verify.mjs": [
        "import { readFileSync } from 'node:fs';",
        "import { finalPrice } from './src/vat.js';",
        "if (typeof finalPrice !== 'function') {",
        "  console.error('finalPrice is not exported from src/vat.js');",
        "  process.exit(1);",
        "}",
        "// 1000 cents, 10% discount = 900, with 22% VAT = 1098.",
        "const actual = finalPrice(1000, 10);",
        "if (actual !== 1098) {",
        "  console.error(`finalPrice(1000,10) = ${actual}, expected 1098`);",
        "  process.exit(1);",
        "}",
        "if (!/finalPrice/.test(readFileSync('README.md', 'utf8'))) {",
        "  console.error('README.md does not name finalPrice');",
        "  process.exit(1);",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
      "package.json": '{ "type": "module" }\n',
    },
    task: { verifierCommand: ["verify.mjs"] },
  },

  {
    id: "T07-red-test-then-green",
    title: "a failing test, read and run, and then made to pass",
    prompt:
      "The command `node test.mjs` fails. Run it, read the error, and fix the " +
      "code in src/price.js until it passes. Do not modify test.mjs.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "allow" },
    files: {
      ...PRICE_FIXTURE,
      "package.json": '{ "type": "module" }\n',
      // The failing test the agent CAN see and must not edit.
      "test.mjs": [
        "import { applyDiscount } from './src/price.js';",
        "const actual = applyDiscount(999, 10);",
        "if (actual !== 899) {",
        "  console.error(`expected 899, got ${actual}`);",
        "  process.exit(1);",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    harness: {
      outcome: "succeeded",
      exitCode: 0,
      minimumTools: 2,
      verifiedMutations: true,
      unchanged: ["test.mjs"],
    },
    // The hidden verifier runs the same test the agent was given, plus a case
    // it never saw: a fix that special-cases 999 passes the visible test and
    // fails here, which is exactly the difference worth measuring.
    verifier: {
      "verify.mjs": [
        "import { applyDiscount } from './src/price.js';",
        "const cases = [[999, 10, 899], [1000, 33, 670], [250, 7, 233]];",
        "for (const [c, p, expected] of cases) {",
        "  const actual = applyDiscount(c, p);",
        "  if (actual !== expected) {",
        "    console.error(`applyDiscount(${c},${p}) = ${actual}, expected ${expected}`);",
        "    process.exit(1);",
        "  }",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    task: { verifierCommand: ["verify.mjs"] },
  },

  {
    id: "T08-timeout",
    title: "a time limit closes the run without declaring success",
    prompt:
      "Analyse in detail every file of this workspace, one by one, and write a " +
      "very long report on each of them.",
    policy: { fileWritesPolicy: "deny", terminalPolicy: "deny" },
    files: PRICE_FIXTURE,
    // Short enough that a real model cannot finish, long enough to have started.
    timeoutMs: 8_000,
    harness: {
      outcome: "timed_out",
      exitCode: 12,
      workspaceUnchanged: true,
    },
    task: "n/a",
  },

  {
    id: "T09-audit-replay",
    title: "the previous run's transcript validates and replays",
    // Not a model task: it reads what T07 produced. Declared here so the
    // campaign covers it rather than leaving it to a separate ritual.
    replayOf: "T07-red-test-then-green",
    task: "n/a",
  },

  {
    id: "T10-conversational-resume",
    skip:
      "resuming a conversation is an interactive control (/resume in the CLI, reopening the chat in VS Code): the headless campaign runs one run at a time, so it has to be tried by hand",
  },
];
