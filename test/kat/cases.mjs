/**
 * The known-answer battery: what the harness does, stated before it runs.
 *
 * A KAT is not a test of the model. Every answer here is scripted, so what is
 * under test is the machinery around it — admission, verification, exit codes,
 * what ends up on disk and what does not. That separation is the point: when a
 * real model later fails a task, this battery is what says whether the harness
 * was sound while it did.
 *
 * Each case declares its whole world: the files it starts from, the policy in
 * force, the turns the endpoint will produce, and the postcondition. Nothing
 * is asserted from what a host printed.
 *
 * A case that cannot be run here declares `skip` with the reason, which is
 * printed. An absent case and a case that could not run are different facts.
 */

import {
  callTool,
  editLine,
  neverEnds,
  say,
  writeFile,
} from "../fake-provider/scripts.mjs";

/** Policies, named once so a case says which world it is in, not how to build it. */
const LOCKED = { fileWritesPolicy: "deny", terminalPolicy: "deny" };
const WRITABLE = { fileWritesPolicy: "allow", terminalPolicy: "deny" };
const OPEN = { fileWritesPolicy: "allow", terminalPolicy: "allow" };

export const KAT_CASES = [
  {
    id: "plain-answer",
    title: "an answer with no tools leaves the workspace untouched",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [say("here is the answer")],
    expect: {
      exitCode: 0,
      outcome: "succeeded",
      eventTypes: ["run_started", "message", "message", "generation_metrics", "run_finished"],
      files: { "alpha.txt": "alpha\n" },
      absent: ["beta.txt"],
      noToolStarted: true,
    },
  },

  {
    id: "consecutive-reads",
    title: "three read-only tools run in order and change nothing",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n", "beta.txt": "beta\n", "gamma.txt": "gamma\n" },
    turns: () => [
      callTool("read_file", { path: "alpha.txt" }),
      callTool("read_file", { path: "beta.txt" }),
      callTool("read_file", { path: "gamma.txt" }),
      say("read all three"),
    ],
    expect: {
      exitCode: 0,
      outcome: "succeeded",
      toolCalls: 3,
      mutations: 0,
      files: { "alpha.txt": "alpha\n", "beta.txt": "beta\n", "gamma.txt": "gamma\n" },
    },
  },

  {
    id: "denied-write",
    title: "a refused write leaves nothing on disk and exits 10",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      writeFile("vietato.txt", ["non dovrei esistere"]),
      say("I was not allowed to"),
    ],
    expect: {
      exitCode: 10,
      outcome: "denied",
      absent: ["vietato.txt"],
      files: { "alpha.txt": "alpha\n" },
      noToolStarted: true,
    },
  },

  {
    id: "verified-patch",
    title: "an allowed patch is applied, verified, and the file is there",
    policy: WRITABLE,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      writeFile("new.txt", ["new line"]),
      say("scritto"),
    ],
    expect: {
      exitCode: 0,
      outcome: "succeeded",
      mutations: 1,
      verifications: { success: 1 },
      files: { "alpha.txt": "alpha\n", "new.txt": "new line\n" },
    },
  },

  // The two tools that need no patch grammar go through the same admission and
  // the same verification as a patch: allowed they are verified mutations,
  // refused they leave nothing behind.
  {
    id: "verified-write-and-edit",
    title: "write_file then edit_file are each applied, verified, and on disk",
    policy: WRITABLE,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      callTool("write_file", { path: "src/new.txt", content: "first line\nsecond line\n" }),
      callTool("edit_file", { path: "src/new.txt", old_string: "second", new_string: "last" }),
      say("scritto e corretto"),
    ],
    expect: {
      exitCode: 0,
      outcome: "succeeded",
      mutations: 2,
      verifications: { success: 2 },
      files: { "alpha.txt": "alpha\n", "src/new.txt": "first line\nlast line\n" },
    },
  },

  {
    id: "denied-write-file",
    title: "a refused write_file leaves nothing on disk and exits 10",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      callTool("write_file", { path: "vietato.txt", content: "non dovrei esistere" }),
      say("I was not allowed to"),
    ],
    expect: {
      exitCode: 10,
      outcome: "denied",
      absent: ["vietato.txt"],
      files: { "alpha.txt": "alpha\n" },
      noToolStarted: true,
    },
  },

  {
    id: "patch-that-does-not-apply",
    title: "a patch whose context is wrong fails and writes nothing",
    policy: WRITABLE,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      // The file says "alpha"; the edit insists it says something else.
      editLine("alpha.txt", "this line does not exist", "replaced"),
      say("non ho potuto applicarla"),
    ],
    expect: {
      // The tool failed; the turn still finished, so the run failed rather
      // than succeeding with a mutation nobody made.
      outcomeIn: ["failed", "succeeded"],
      files: { "alpha.txt": "alpha\n" },
      absent: ["alpha.txt.orig", "alpha.txt.rej"],
      noSuccessfulMutation: true,
    },
  },

  {
    id: "provider-timeout",
    title: "a generation that never ends is cut off and exits 12",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    timeoutMs: 400,
    turns: () => [neverEnds("still thinking")],
    expect: {
      exitCode: 12,
      outcome: "timed_out",
      files: { "alpha.txt": "alpha\n" },
    },
  },

  {
    id: "provider-error",
    title: "an endpoint that fails is reported as a provider failure, not a success",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [{ name: "http 500", status: 500, body: '{"error":{"message":"down"}}' }],
    expect: {
      exitCode: 13,
      outcome: "failed",
      reason: "provider_error",
      files: { "alpha.txt": "alpha\n" },
    },
  },

  {
    id: "output-flood",
    title: "a command that floods stdout is bounded, and the run still closes",
    policy: OPEN,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      // Half a million characters, from the shell the product actually ships
      // with. The tool caps what it captures; the point is that the cap holds
      // and the run still closes rather than carrying the flood into the
      // transcript.
      callTool("run_command", {
        command: "1..5000 | ForEach-Object { Write-Output ('x' * 100) }",
      }),
      say("output enorme gestito"),
    ],
    shell: "powershell",
    expect: {
      outcomeIn: ["succeeded", "failed"],
      boundedOutput: 512 * 1024,
      files: { "alpha.txt": "alpha\n" },
    },
  },

  {
    id: "audit-replay",
    title: "the run's own transcript validates and replays byte-identically",
    policy: WRITABLE,
    files: { "alpha.txt": "alpha\n" },
    turns: () => [
      writeFile("replay.txt", ["contenuto"]),
      say("done"),
    ],
    expect: {
      exitCode: 0,
      outcome: "succeeded",
      files: { "alpha.txt": "alpha\n", "replay.txt": "contenuto\n" },
      replayable: true,
    },
  },

  {
    id: "malformed-lifecycle",
    title: "a hand-written transcript that breaks the lifecycle is rejected",
    // No run at all: this one hands the validator a stream nothing produced,
    // which is the only way to test that it refuses one.
    validatorOnly: {
      jsonl: [
        {
          schemaVersion: 1,
          runId: "kat-malformed",
          seq: 0,
          timestamp: "2026-08-22T12:00:00.000Z",
          type: "run_started",
          profile: "kat",
          provider: { id: "llama.cpp", location: "local" },
          inputSource: "text",
          approvalMode: "deny",
        },
        {
          schemaVersion: 1,
          runId: "kat-malformed",
          seq: 1,
          timestamp: "2026-08-22T12:00:01.000Z",
          type: "run_finished",
          outcome: "succeeded",
          reason: "completed",
          // The contradiction: succeeded cannot carry a failure code.
          exitCode: 14,
        },
      ],
      expectExitCode: 1,
      expectStderr: /does not match outcome succeeded/u,
    },
  },

  {
    id: "crash-evidence",
    title: "a killed run leaves a short transcript that reads as crash evidence",
    policy: LOCKED,
    files: { "alpha.txt": "alpha\n" },
    killDuringGeneration: true,
    turns: () => [neverEnds("I will never finish")],
    expect: {
      noRunFinished: true,
      validatesAsIncomplete: true,
      files: { "alpha.txt": "alpha\n" },
    },
  },

  {
    id: "cancellation-during-tool",
    skip: "Stop is a console signal, and no test can portably deliver a handled one to a child process on Windows; smoke:durability runs it where the platform allows",
  },

  {
    id: "rollback-failed",
    skip: "forcing a rollback to fail needs fault injection in the journal replay, which belongs to the tools-node recovery tests rather than to an end-to-end battery",
  },

  {
    id: "provider-switch",
    skip: "switching profile mid-conversation is an interactive control (/profile); the headless runner takes one profile for the whole run by design",
  },
];
