#!/usr/bin/env node
/**
 * Q2 tool-surface A/B runner.
 *
 * Every case gets a fresh workspace, transcript and orchestrator. The model,
 * profile, seed, prompt and fixture stay fixed; only the named tool group (or
 * one observation behavior) changes. Results live under .tmp/q2-ab and never
 * contain the configured API key.
 *
 *   node test/q2-ab/run.mjs --profile remote-lite --group all --variant both
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Transcript, TurnOrchestrator } from "@localharness/core";
import { createGenerateFn, profileOrchestratorOptions } from "@localharness/host";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import { planRemoteCampaign, RemoteSpendLedger } from "./remoteBudget.mjs";
import { scoreStagnation } from "./stagnationScore.mjs";
import {
  composeCodingSystemPrompt,
  createDefaultTools,
  loadGlobalConfigCatalog,
  modelApiKey,
  readFileTool,
  resolveShell,
  runCommandTool,
} from "@localharness/tools-node";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const args = process.argv.slice(2);
const valueAfter = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const profile = valueAfter("--profile", process.env.LOCALHARNESS_PROFILE);
const requestedGroup = valueAfter("--group", "all");
const requestedVariant = valueAfter("--variant", "both");
const apiBaseOverride = valueAfter("--api-base", process.env.LOCALHARNESS_API_BASE);
const contextSizeRaw = valueAfter(
  "--context-size",
  process.env.LOCALHARNESS_CONTEXT_SIZE,
);
const contextSize =
  contextSizeRaw === undefined ? undefined : Number(contextSizeRaw);
const seed = Number(valueAfter("--seed", "4242"));
const minimumReclaimBytes = Number(
  valueAfter(
    "--minimum-reclaim-bytes",
    process.env.LOCALHARNESS_CONTEXT_EPOCH_MIN_RECLAIM_BYTES ?? "4096",
  ),
);
/**
 * Repetitions per arm. One is the trap the census names by hand: on this bench
 * 2 tasks in 5 change verdict between identical runs, so a single pass measures
 * the noise, not the tool. Each repetition uses seed + index; the two arms of a
 * repetition run back to back so drift (thermal, cache, server state) lands on
 * both.
 */
const repeat = Number(valueAfter("--repeat", "1"));
/** Do not start a case above this GPU temperature. */
const maxTempC = Number(valueAfter("--max-temp", "70"));
/** Fixed pause between cases, so one case never starts inside another's heat. */
const pauseMs = Number(valueAfter("--pause-ms", "20000"));
/**
 * Ceiling DURING the case, not only at the start. The start threshold is not
 * enough: in one campaign every case reached 87 C and one reached 91, above the
 * cutoff the bench set itself. A case exceeding this limit is marked thermally
 * invalid and stays out of the medians, instead of being silently averaged in
 * with the healthy ones. The arm that errs most is also the one that heats
 * most, so ignoring this would distort exactly the comparison being made.
 */
const hardMaxC = Number(valueAfter("--hard-max", "88"));
/**
 * How long to wait at most for the GPU to cool before proceeding anyway.
 * Without this ceiling a campaign left running overnight can sit for hours on
 * an idle floor that never drops — and you find it stalled rather than
 * finished. When it expires the case starts anyway and says so: a measurement
 * started hot can be declared, a stalled campaign cannot.
 */
const coolTimeoutMs = Number(valueAfter("--cool-timeout-ms", "600000"));
/**
 * Build the fixtures and stop: no model, no GPU. It exists to prove that a new
 * group really does prepare its workspace and that its prompt exists, before
 * spending an evening to find out.
 */
const fixtureOnly = args.includes("--fixture-only");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const runRoot = path.join(repoRoot, ".tmp", "q2-ab", stamp);

const groups = [
  "dependencies",
  "history",
  "read_file",
  "git_state",
  // Presence, not variant: the three navigation primitives, the transactional
  // mutation and the shell lifeboat. With these the catalogue is mapped in
  // full.
  "find_files",
  "search_text",
  "read_file_presence",
  "file_edits",
  "run_command",
  // The same five primitives, second fixture. The first asks WHERE SOME
  // CONTENT IS, and on that question the model always resolves with
  // search_text: the other four came out inert, but the measurement could not
  // tell "useless" from "never asked". This one asks instead what the TREE
  // LOOKS LIKE, where there is no string to search for.
  "find_files_struct",
  "search_text_struct",
  "read_file_struct",
  // Host surface: the catalogue stays identical, the configuration changes.
  "tail_reminder",
  "tail_reminder_long",
  // Same catalogue and same long fixture; in the candidate only the
  // provider-bound copy changes, with the historical reasoning removed from it.
  "reasoning_history",
  // A genuinely sequential variant: the verifier reveals one change at a time,
  // so the epoch has several continuations over which to amortise the initial
  // cache miss instead of only the two of the previous fixture.
  "reasoning_history_long",
  // Causal floor A/B: both arms rewrite reasoning, but the baseline accepts
  // any positive reclaim while the candidate requires the configured floor.
  "reasoning_epoch_floor",
  // P2, first-emission projection. Same sequential fixture, same catalog: the
  // candidate compacts run_command output as it ENTERS the history, so unlike
  // every epoch group above it must show a saving with NO extra prefill — the
  // prefix it writes is the prefix it keeps.
  "observation_projection",
];

// Future opt-in policies are kept out of `--group all`: that alias predates
// them and is already an expensive catalog census. `--group future` is the
// explicit campaign for these three fixtures, so adding an experiment cannot
// silently add paid/GPU cases to an old command line.
const futureGroups = [
  "tool_routing",
  "stagnation_recoverable",
  "stagnation_hopeless",
];
const acceptedGroups = [...groups, ...futureGroups];
/**
 * The groups that measure the HOST SURFACE instead of the tool catalogue.
 *
 * The candidate arm switches off a piece of text the host adds by itself and
 * that no catalogue removal can touch. The tail reminder alone weighs 2,127
 * bytes on EVERY generation — more than three of the four removed tools put
 * together — and no measurement has ever shown its value: its A/B measured it
 * as null, 18 passes with and 18 without over 40 cases, and it is off by
 * default.
 *
 * Each entry says how the candidate arm's configuration is built.
 */
const HOST_GROUPS = {
  // NOTE: reanchorPolicy is now off BY DEFAULT, so these two
  // groups compare the default (off) against on — the direction is reversed
  // relative to when they were written. They stay because the measurement is
  // still the right one if it is ever switched back on for a model with an
  // aggressive sliding window.
  //
  // reanchorPolicy: false removes DEFAULT_TAIL_REMINDER from the copy sent to
  // the provider. The switch already exists in configuration: this is not
  // testing new code, it is measuring a default.
  tail_reminder: (config) => ({
    ...config,
    agent: { ...config.agent, reanchorPolicy: false },
  }),
  // Same knob, long task. The reminder plausibly defends against DRIFT - the
  // model that stops verifying after many generations, or that closes on "now
  // I'll check" - and a four-generation task gives it no chance to go wrong.
  // If the short fixture ties, this is the one that decides.
  tail_reminder_long: (config) => ({
    ...config,
    agent: { ...config.agent, reanchorPolicy: false },
  }),
  // P2. The fixture re-runs one verifier after every correction, so its
  // run_command output is the repeated cost the projection is meant to cut.
  // The budget is deliberately small against that output and far above the
  // configured floor, so the arms differ by a measurable amount rather than
  // by rounding.
  observation_projection: (config) => ({
    ...config,
    agent: {
      ...config.agent,
      observationProjection: { budgetsByTool: { run_command: 1024 } },
    },
  }),
  // P1B. The full host registry remains executable in both arms. Only the
  // provider-visible schema changes: two base tools plus the git group earned
  // by literal words in the opening request. The mutation group deliberately
  // stays hidden, proving that conditional routing is not merely an allowlist.
  tool_routing: (config) => ({
    ...config,
    agent: {
      ...config.agent,
      toolRouting: {
        include: ["read_file", "search_text"],
        groups: [
          {
            name: "git",
            include: ["git_log", "git_blame"],
            when: ["git", "commit", "branch"],
          },
          {
            name: "mutation",
            include: ["edit_file", "write_file", "delete_file", "run_command"],
            when: ["edit", "modify", "fix"],
          },
        ],
      },
    },
  }),
  // P3. Two failed calls are recoverable in the positive fixture; the third
  // failed call is the candidate ceiling in the hopeless fixture. Baseline is
  // forced to no stagnation policy below, leaving LoopBudget's existing six
  // consecutive-failure limit as the control.
  stagnation_recoverable: (config) => ({
    ...config,
    agent: { ...config.agent, stagnation: { maxFailedCalls: 3 } },
  }),
  stagnation_hopeless: (config) => ({
    ...config,
    agent: { ...config.agent, stagnation: { maxFailedCalls: 3 } },
  }),
};

/** The configuration to build the orchestrator with for this arm. */
function configForVariant(group, variant, config) {
  // A developer profile may already arm an experimental policy. The A/B must
  // still have a true control arm, so these feature groups explicitly remove
  // the policy in baseline and apply the campaign-owned policy in candidate.
  if (group === "tool_routing") {
    if (variant === "candidate") return HOST_GROUPS.tool_routing(config);
    return { ...config, agent: { ...config.agent, toolRouting: undefined } };
  }
  if (group === "stagnation_recoverable" || group === "stagnation_hopeless") {
    if (variant === "candidate") return HOST_GROUPS[group](config);
    return { ...config, agent: { ...config.agent, stagnation: undefined } };
  }
  if (isReasoningHistoryGroup(group)) {
    return {
      ...config,
      // The server flag stays the same in both arms: the only variable is the
      // host projection declared in the orchestrator profile.
      model: { ...config.model, preserveThinking: true },
      agent: {
        ...config.agent,
        // The long fixture deliberately re-runs the same verifier after every
        // single correction. The budget stays identical in both arms, but it
        // must allow that protocol instead of classifying it as a degenerate
        // loop at the third identical command.
        maxIdenticalCalls:
          isLongReasoningGroup(group)
            ? 8
            : config.agent.maxIdenticalCalls,
        contextEpoch:
          variant === "candidate" || group === "reasoning_epoch_floor"
            ? {
                triggerRatio: 0.9,
                minimumReclaimBytes:
                  group === "reasoning_epoch_floor" && variant === "baseline"
                    ? 1
                    : minimumReclaimBytes,
                minimumGeneration: 1,
                // One emergency rewrite per ordinary coding turn. Editing an
                // old prefix invalidates llama.cpp's reusable suffix; a second
                // epoch eight generations later cost more prefill than the
                // logical context it reclaimed in the 15-generation A/B.
                minimumGenerationGap: 64,
              }
            : undefined,
      },
    };
  }
  const mutate = HOST_GROUPS[group];
  if (!mutate || variant !== "candidate") return config;
  return mutate(config);
}

function isReasoningHistoryGroup(group) {
  return group === "reasoning_history" || isLongReasoningGroup(group);
}

function isLongReasoningGroup(group) {
  return group === "reasoning_history_long" || group === "reasoning_epoch_floor";
}

/**
 * The sequential verifier fixture: one correction at a time, the same command
 * re-run after each. It is shared by the epoch groups and by the observation
 * projection because both need the SAME thing — a long turn whose repeated
 * command output is the bulk of the context.
 */
function usesSequentialFixture(group) {
  return isLongReasoningGroup(group);
}

// The groups that share the structural fixture, and which tool they remove.
const STRUCT_GROUPS = {
  find_files_struct: "find_files",
  search_text_struct: "search_text",
  read_file_struct: "read_file",
};
const selectedGroups =
  requestedGroup === "all"
    ? groups
    : requestedGroup === "future"
      ? futureGroups
      : [requestedGroup];
const selectedVariants =
  requestedVariant === "both" ? ["baseline", "candidate"] : [requestedVariant];

if (!profile) throw new Error("Passa --profile <nome> o LOCALHARNESS_PROFILE.");
if (selectedGroups.some((group) => !acceptedGroups.includes(group))) {
  throw new Error(
    `Invalid group. Values: ${acceptedGroups.join(", ")}, all, future`,
  );
}
if (selectedVariants.some((variant) => !["baseline", "candidate"].includes(variant))) {
  throw new Error("Invalid variant. Values: baseline, candidate, both");
}
if (!Number.isInteger(seed)) throw new Error("--seed must be an integer");
if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat must be >= 1");
if (!Number.isInteger(minimumReclaimBytes) || minimumReclaimBytes < 1) {
  throw new Error("--minimum-reclaim-bytes must be a positive integer");
}
if (
  contextSize !== undefined &&
  (!Number.isInteger(contextSize) || contextSize < 1)
) {
  throw new Error("--context-size must be a positive integer");
}

const catalog = await loadGlobalConfigCatalog({
  ...process.env,
  LOCALHARNESS_PROFILE: profile,
});
const loaded = catalog.active;
const config = loaded.config;
const apiBase = apiBaseOverride ?? config.model.apiBase;
const endpointKind = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/)/u.test(
  apiBase,
)
  ? "local"
  : "remote";

// P5. A local endpoint passes through untouched; a remote one does not start
// until the spend is authorized and every ceiling is named. See remoteBudget.mjs
// for why none of them has a default.
const remoteBudget = planRemoteCampaign({
  endpointKind,
  plannedCases: repeat * selectedGroups.length * selectedVariants.length,
  flags: {
    authorization: valueAfter("--remote-authorized"),
    maxTasks: valueAfter("--remote-max-tasks"),
    maxGenerations: valueAfter("--remote-max-generations"),
    maxTokens: valueAfter("--remote-max-tokens"),
    caseTimeoutMs: valueAfter("--remote-case-timeout-ms"),
    multiTaskReviewed: args.includes("--remote-multi-task-reviewed"),
  },
});
const remoteSpend = new RemoteSpendLedger(remoteBudget);
if (remoteBudget) {
  console.log(
    `endpoint REMOTO autorizzato: "${remoteBudget.authorization}" | ` +
      `max ${remoteBudget.maxTasks} caso/i, ${remoteBudget.maxGenerations} generazioni, ` +
      `${remoteBudget.maxTokens} tokens, ${remoteBudget.caseTimeoutMs} ms timeout per case`,
  );
}

await mkdir(runRoot, { recursive: true });

if (fixtureOnly) {
  for (const group of selectedGroups) {
    const workspace = path.join(runRoot, `${group}-fixture`, "workspace");
    await mkdir(workspace, { recursive: true });
    const task = await createFixture(group, workspace);
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(workspace, { recursive: true });
    console.log(`${group}: ${entries.length} entries | prompt ${task.prompt.length} characters`);
    for (const variant of selectedVariants) {
      const names = toolsFor(group, variant, workspace).map((tool) => tool.spec.name);
      const inspection = await inspectProviderCatalog(
        group,
        variant,
        workspace,
        task.prompt,
      );
      console.log(`   ${variant.padEnd(9)} ${names.length} registrati: ${names.join(", ")}`);
      console.log(
        `   ${variant.padEnd(9)} ${inspection.visible.length} visibili: ${inspection.visible.join(", ")}; ` +
          `gruppi=${inspection.activatedGroups.join(",") || "nessuno"}`,
      );
    }
    // In the host groups both arms have the SAME catalogue: the difference is
    // in the orchestrator options, and without printing it a candidate arm that
    // changes nothing would be indistinguishable from "no effect". That is the
    // defect this campaign has already paid for four times elsewhere.
    if (HOST_GROUPS[group]) {
      for (const variant of selectedVariants) {
        const options = profileOrchestratorOptions(
          configForVariant(group, variant, config),
          () => undefined,
        );
        const reminder = options.tailReminder;
        console.log(
          `   ${variant.padEnd(9)} tailReminder: ${reminder ? `${reminder.length} byte` : "ASSENTE"}`,
        );
        // Same reason: an arm whose only difference is the projection of
        // observations must declare it here, otherwise "no effect" and "policy
        // never applied" look the same.
        const projection = options.observationProjection;
        console.log(
          `   ${variant.padEnd(9)} observationProjection: ${
            projection
              ? Object.entries(projection.budgetsByTool)
                  .map(([tool, bytes]) => `${tool}=${bytes}B`)
                  .join(", ")
              : "ASSENTE"
          }`,
        );
        const routing = options.toolRouting;
        const routedGroups = routing?.groups?.map((entry) => entry.name).join(",") ?? "";
        console.log(
          `   ${variant.padEnd(9)} toolRouting: ${
            routing
              ? `base=[${routing.include.join(",")}] groups=[${routedGroups}]`
              : "ASSENTE"
          }`,
        );
        const stagnation = options.stagnation;
        console.log(
          `   ${variant.padEnd(9)} stagnation: ${
            stagnation ? JSON.stringify(stagnation) : "ASSENTE"
          }`,
        );
      }
    }
    if (isReasoningHistoryGroup(group)) {
      for (const variant of selectedVariants) {
        const variantConfig = configForVariant(group, variant, config);
        console.log(
          `   ${variant.padEnd(9)} provider reasoning: ${variantConfig.agent.contextEpoch ? "EPOCH" : "KEEP"}; ` +
            `minimumReclaimBytes: ${variantConfig.agent.contextEpoch?.minimumReclaimBytes ?? "n/a"}; ` +
            `preserveThinking: ${variantConfig.model.preserveThinking}`,
        );
      }
    }
  }
  console.log(`
fixture create sotto ${path.relative(repoRoot, runRoot)}`);
  process.exit(0);
}

/**
 * CPU-only routing proof used by --fixture-only. A scripted one-generation
 * model records the exact schema array sent by the real orchestrator, so the
 * dry-run detects a policy that parses but never narrows the provider view.
 */
async function inspectProviderCatalog(group, variant, workspace, prompt) {
  let visible = [];
  const events = [];
  const variantConfig = configForVariant(group, variant, config);
  const orchestrator = new TurnOrchestrator({
    generate: async (_messages, tools) => {
      visible = tools.map((tool) => tool.function.name);
      return {
        message: { role: "assistant", content: "fixture inspection complete" },
        finishReason: "stop",
      };
    },
    tools: toolsFor(group, variant, workspace),
    transcript: new Transcript((event) => events.push(event)),
    systemMessage: "fixture-only catalog inspection",
    ...profileOrchestratorOptions(variantConfig, () => contextSize),
  });
  await orchestrator.runTurn(prompt);
  const resolution = events.find((event) => event.type === "tool_routing_resolved");
  return {
    visible,
    activatedGroups: resolution?.activatedGroups ?? [],
  };
}

const client = new LlamaCppClient({
  apiBase,
  apiKey: modelApiKey(config.model, process.env),
  model: config.model.model,
});

/**
 * Wait until the provider can really generate, not merely answer.
 *
 * llama-server starts listening BEFORE the weights are ready: `/v1/models`
 * answers 200 while a completion still returns
 * `503 {"message":"Loading model"}`. A campaign started in that window loses
 * its first case to a `provider_error` that has nothing to do with the arms
 * being compared — measured once, and it cost exactly one baseline run.
 *
 * The check is a one-token generation: the only question that distinguishes
 * "listening" from "ready".
 */
async function waitForProvider(timeoutMs = 600_000) {
  const url = `${apiBase.replace(/\/$/, "")}/chat/completions`;
  const apiKey = modelApiKey(config.model, process.env);
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: config.model.model,
          messages: [{ role: "user", content: "ok" }],
          max_tokens: 1,
        }),
      });
      if (response.ok) {
        if (announced) console.log("provider pronto");
        return true;
      }
    } catch {
      // Connection refused: the server is not listening yet.
    }
    if (!announced) {
      console.log(`waiting for the provider at ${apiBase} ...`);
      announced = true;
    }
    await sleep(3_000);
  }
  throw new Error(
    `the provider at ${apiBase} did not serve a generation within ${Math.round(timeoutMs / 1000)} s`,
  );
}

// Polling a paid endpoint with one-token generations would spend outside the
// campaign ledger (and could repeat for ten minutes). Remote readiness is the
// first budgeted case itself; only a local llama-server gets the warm-up poll.
if (!remoteBudget) {
  await waitForProvider(Number(valueAfter("--provider-timeout-ms", "600000")));
}

const results = [];
campaign: for (let repetition = 0; repetition < repeat; repetition += 1) {
  for (const group of selectedGroups) {
    for (const variant of selectedVariants) {
      const cooled = await coolDown(`${group}/${variant} #${repetition + 1}`);
      const result = await runCase(group, variant, seed + repetition, repetition + 1);
      result.startedCool = cooled;
      results.push(result);
      printResult(result);
      // Checked after every case, never before the first: one case can
      // overshoot a ceiling, and the campaign ends there instead of
      // continuing to overshoot it. The report below is still written.
      const stop = remoteSpend.recordCase(result).stopReason();
      if (stop) {
        console.log(`\nCAMPAGNA REMOTA FERMATA: ${stop}`);
        break campaign;
      }
      await sleep(pauseMs);
    }
  }
}

/**
 * One line per arm instead of one per run. With repetitions the interesting
 * number is never a single value: it is how often the arm passed and where the
 * middle of its cost sits. The median is used rather than the mean because a
 * single runaway turn would otherwise decide the verdict on its own.
 */
function summarize(rows) {
  const middle = (values) => {
    const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
    if (sorted.length === 0) return undefined;
    const half = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[half]
      : Math.round((sorted[half - 1] + sorted[half]) / 2);
  };
  const summary = [];
  for (const group of selectedGroups) {
    for (const variant of selectedVariants) {
      const all = rows.filter((row) => row.group === group && row.variant === variant);
      if (all.length === 0) continue;
      // The medians are computed over healthy cases only: a cooked case
      // measures the heatsink, not the tool.
      const arm = all.filter((row) => !row.thermallyInvalid);
      summary.push({
        group,
        variant,
        runs: all.length,
        thermallyInvalid: all.length - arm.length,
        passed: arm.filter((row) => row.status === "pass").length,
        // Not an average of verdicts: the list of outcomes in order, because a
        // task that flips between runs says something an average hides.
        verdicts: arm.map((row) => (row.status === "pass" ? "P" : "F")).join(""),
        generationsMedian: middle(arm.map((row) => row.generations)),
        promptTokensMedian: middle(arm.map((row) => row.promptTokens)),
        cachedPromptTokensMedian: middle(arm.map((row) => row.cachedPromptTokens)),
        processedPromptTokensMedian: middle(arm.map((row) => row.processedPromptTokens)),
        processedContinuationTokensMedian: middle(
          arm.map((row) => row.processedContinuationTokens),
        ),
        toolSchemaBytesMedian: middle(arm.map((row) => row.toolSchemaBytes)),
        visibleToolCountMedian: middle(
          arm.map((row) =>
            typeof row.toolRoutingResolution === "object"
              ? row.toolRoutingResolution.visibleToolCount
              : row.toolCount,
          ),
        ),
        failedToolCallsMedian: middle(arm.map((row) => row.failedToolCalls)),
        stopReasons: arm.map((row) => row.stopReason ?? row.error ?? "none"),
        requestContextBytesFinalMedian: middle(
          arm.map((row) => row.requestContextBytesFinal),
        ),
        assistantReasoningBytesFinalMedian: middle(
          arm.map((row) => row.assistantReasoningBytesFinal),
        ),
        contextEpochsMedian: middle(arm.map((row) => row.contextEpochs)),
        observationsProjectedMedian: middle(
          arm.map((row) => row.observationsProjected),
        ),
        observationBytesReclaimedMedian: middle(
          arm.map((row) => row.observationBytesReclaimed),
        ),
        reasoningBytesRemovedMedian: middle(
          arm.map((row) => row.reasoningBytesRemoved),
        ),
        observationBytesMedian: middle(arm.map((row) => row.toolObservationBytesFinal)),
        elapsedMsMedian: middle(arm.map((row) => row.elapsedMs)),
        modelTimeMsMedian: middle(arm.map((row) => row.modelTimeMs)),
        gpuPeakC: Math.max(...all.map((row) => row.gpuPeakC ?? 0)) || undefined,
      });
    }
  }
  return summary;
}

const summary = summarize(results);
const report = {
  schemaVersion: 2,
  createdAt: new Date().toISOString(),
  profile: loaded.name,
  model: config.model.model,
  endpointKind,
  contextSize,
  seed,
  repeat,
  // Present only for a remote campaign: who authorized the spend, the ceilings
  // they set, and what was actually spent — beside the numbers it paid for.
  ...(remoteBudget ? { remoteSpend: remoteSpend.snapshot() } : {}),
  maxTempC,
  hardMaxC,
  pauseMs,
  summary,
  results,
};

console.log("\nsummary per arm (A = with the tool, B = without):");
for (const row of summary) {
  console.log(
    [
      `${row.group}/${row.variant}`,
      `run=${row.runs}`,
      `pass=${row.passed}/${row.runs} [${row.verdicts}]`,
      `gen~${row.generationsMedian ?? "n/a"}`,
      `prompt~${row.promptTokensMedian ?? "n/a"}`,
      `cached~${row.cachedPromptTokensMedian ?? "n/a"}`,
      `prefill~${row.processedPromptTokensMedian ?? "n/a"}`,
      `prefill-cont~${row.processedContinuationTokensMedian ?? "n/a"}`,
      `schema~${row.toolSchemaBytesMedian ?? "n/a"}B`,
      `visible-tools~${row.visibleToolCountMedian ?? "n/a"}`,
      `failed-tools~${row.failedToolCallsMedian ?? "n/a"}`,
      `ctx~${row.requestContextBytesFinalMedian ?? "n/a"}B`,
      `reasoning-src~${row.assistantReasoningBytesFinalMedian ?? "n/a"}B`,
      `epochs~${row.contextEpochsMedian ?? "n/a"}`,
      `proj~${row.observationsProjectedMedian ?? "n/a"}`,
      `proj-recuperati~${row.observationBytesReclaimedMedian ?? "n/a"}B`,
      `removed~${row.reasoningBytesRemovedMedian ?? "n/a"}B`,
      `oss~${row.observationBytesMedian ?? "n/a"}`,
      `ms~${row.elapsedMsMedian ?? "n/a"}`,
      `model-ms~${row.modelTimeMsMedian ?? "n/a"}`,
      `gpuPeak=${row.gpuPeakC ?? "n/a"}C`,
      ...(row.thermallyInvalid > 0 ? [`SCARTATI PER CALORE=${row.thermallyInvalid}`] : []),
    ].join(" | "),
  );
}
await writeFile(
  path.join(runRoot, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
  "utf8",
);
console.log(`report: ${path.relative(repoRoot, path.join(runRoot, "report.json"))}`);

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * GPU temperature in Celsius, or undefined where no sensor answers. Undefined
 * is reported as undefined and never as zero: a missing measurement must not
 * look like a cold machine.
 */
function gpuTemperature() {
  try {
    const out = execFileSync(
      "nvidia-smi",
      ["--query-gpu=temperature.gpu", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 5_000, windowsHide: true },
    );
    const value = Number(out.trim().split(/\r?\n/u)[0]);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Block until the GPU is back under the ceiling; a hot run is an incident. */
async function coolDown(label) {
  let temperature = gpuTemperature();
  if (temperature === undefined) return true;
  let announced = false;
  const deadline = Date.now() + coolTimeoutMs;
  while (temperature > maxTempC) {
    if (!announced) {
      console.log(`thermal wait before ${label}: ${temperature} C > ${maxTempC} C`);
      announced = true;
    }
    if (Date.now() > deadline) {
      console.log(
        `WAIT EXPIRED at ${temperature} C after ${Math.round(coolTimeoutMs / 60000)} min: ` +
          `${label} starts anyway, and the case declares it`,
      );
      return false;
    }
    await sleep(15_000);
    temperature = gpuTemperature() ?? 0;
  }
  if (announced) console.log(`ripresa a ${temperature} C`);
  return true;
}

async function runCase(group, variant, caseSeed, repetition) {
  // The repetition is part of the path. Without it, the three repetitions of
  // one arm shared a single folder: the git fixtures found the repository
  // already initialised and committed on top of it — two "base" commits and an
  // "untracked" file that turned out tracked — and a fixture that mutates the
  // workspace would have restarted from the state left by the previous
  // repetition. Transcript and result overwrote each other too.
  const caseRoot = path.join(runRoot, `${group}-${variant}-r${repetition}`);
  const workspace = path.join(caseRoot, "workspace");
  await mkdir(workspace, { recursive: true });
  const task = await createFixture(group, workspace);
  const events = [];
  const transcript = new Transcript((event) => events.push(event));
  const tools = toolsFor(group, variant, workspace);
  const composed = composeCodingSystemPrompt(
    config.systemMessage,
    { workspaceRoot: workspace },
  );
  // The host groups do not remove a tool: they change the CONFIGURATION the
  // orchestrator is built with. It is the only way to measure the text the
  // host adds by itself, which no catalogue removal can touch.
  const orchestratorConfig = configForVariant(group, variant, config);
  const baseGenerate = createGenerateFn(client, orchestratorConfig, {
    seed: caseSeed,
  });
  const generate = remoteBudget
    ? async (...generationArgs) => {
        const blocked = remoteSpend.beforeGeneration();
        if (blocked) throw new Error(`REMOTE_BUDGET_STOP: ${blocked}`);
        const generated = await baseGenerate(...generationArgs);
        remoteSpend.recordGeneration(generated.metrics);
        return generated;
      }
    : baseGenerate;
  const orchestrator = new TurnOrchestrator({
    generate,
    tools,
    transcript,
    systemMessage: composed.message,
    systemPromptSourceBytes: composed.sourceBytes,
    ...profileOrchestratorOptions(orchestratorConfig, () => contextSize),
    policy: () => ({ ruling: "allowed", reason: "isolated Q2 A/B fixture" }),
    confirm: async () => true,
  });

  const started = Date.now();
  // The peak matters more than the average: a run that touched 87 C is not a
  // measurement, it is an incident to repeat under a lower ceiling.
  const temperatures = [];
  const sampleTemperature = () => {
    const value = gpuTemperature();
    if (value !== undefined) temperatures.push(value);
  };
  sampleTemperature();
  const sampler = setInterval(sampleTemperature, 2_000);
  let turn;
  let error;
  // A remote case gets a real deadline, not a note in a procedure: the turn is
  // cancelled at the authorized timeout instead of being measured afterwards.
  // A local campaign passes no signal and behaves exactly as before.
  const deadline = remoteBudget
    ? AbortSignal.timeout(remoteBudget.caseTimeoutMs)
    : undefined;
  try {
    turn = await orchestrator.runTurn(task.prompt, undefined, deadline);
  } catch (caught) {
    error = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
  }
  const timedOut = deadline?.aborted === true;
  clearInterval(sampler);
  sampleTemperature();
  const elapsedMs = Date.now() - started;
  const transcriptPath = path.join(caseRoot, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    "utf8",
  );

  const proposed = events.filter((event) => event.type === "tool_call_proposed");
  const finished = events.filter((event) => event.type === "tool_call_finished");
  const ledgers = events.filter((event) => event.type === "context_accounting");
  const metrics = events.filter((event) => event.type === "generation_metrics");
  // P2 evidence, kept apart from the epoch counters: these bytes were never
  // sent, whereas reclaimed epoch bytes were sent once and then withdrawn.
  const projections = events.filter(
    (event) => event.type === "observation_projected",
  );
  const routingResolution = events.find(
    (event) => event.type === "tool_routing_resolved",
  );
  const names = proposed.map((event) => event.request.name);
  const finalText = turn?.finalText ?? "";
  // await: a score may need to reread the workspace to verify a mutation, and
  // a check that trusts the model's text is not a check.
  const score = await task.score({
    finalText,
    names,
    finished,
    proposed,
    turn,
    error,
  });
  const finalLedger = ledgers.at(-1);
  const result = {
    group,
    variant,
    repetition,
    seed: caseSeed,
    providerReasoningHistory:
      orchestratorConfig.agent.contextEpoch
        ? "epoch"
        : "preserved",
    contextEpochPolicy: orchestratorConfig.agent.contextEpoch ?? "disabled",
    // Declared in the result for the same reason the --fixture-only printout
    // shows it: without it, "policy absent" and "policy with no effect" are
    // indistinguishable to whoever reads the report months later.
    observationProjectionPolicy:
      orchestratorConfig.agent.observationProjection ?? "disabled",
    toolRoutingPolicy: orchestratorConfig.agent.toolRouting ?? "disabled",
    toolRoutingResolution: routingResolution
      ? {
          catalogToolCount: routingResolution.catalogToolCount,
          visibleToolCount: routingResolution.visibleToolCount,
          activatedGroups: routingResolution.activatedGroups,
        }
      : "disabled",
    stagnationPolicy: orchestratorConfig.agent.stagnation ?? "disabled",
    gpuStartC: temperatures[0],
    gpuPeakC: temperatures.length > 0 ? Math.max(...temperatures) : undefined,
    thermallyInvalid:
      temperatures.length > 0 && Math.max(...temperatures) > hardMaxC,
    status: score.pass && !error ? "pass" : "fail",
    score: score.detail,
    // Structured verifier evidence for gate 4. `score` is evaluated after the
    // turn and may reread the workspace; keeping it separate from finalText
    // lets the gate prove that both arms actually ran a postcondition instead
    // of inferring verification from the model's prose.
    postcondition: {
      status: score.pass ? "passed" : "failed",
      detail: score.detail,
    },
    stopReason: turn?.stopReason,
    error,
    // Only ever true for a remote case: the authorized deadline fired and the
    // turn was cancelled. The campaign stops after it, by design.
    ...(timedOut ? { timedOut: true } : {}),
    elapsedMs,
    generations: metrics.length,
    promptTokens: sumMetrics(metrics, "promptTokens"),
    cachedPromptTokens: sumKnownMetrics(metrics, "cachedPromptTokens"),
    processedPromptTokens: sumKnownMetrics(metrics, "processedPromptTokens"),
    firstProcessedPromptTokens: metrics[0]?.metrics?.processedPromptTokens,
    processedContinuationTokens: sumKnownMetrics(
      metrics.slice(1),
      "processedPromptTokens",
    ),
    cachedContinuationTokens: sumKnownMetrics(
      metrics.slice(1),
      "cachedPromptTokens",
    ),
    completionTokens: sumMetrics(metrics, "completionTokens"),
    modelTimeMs: sumKnownMetrics(metrics, "modelTimeMs"),
    observationsProjected: projections.length,
    observationBytesReclaimed: projections.reduce(
      (total, event) => total + event.reclaimedBytes,
      0,
    ),
    toolCalls: names,
    successfulToolCalls: finished.filter((event) => event.outcome.status === "succeeded").length,
    failedToolCalls: finished.filter((event) => event.outcome.status === "failed").length,
    toolCount: ledgers[0]?.toolCount,
    toolSchemaBytes: ledgers[0]?.toolSchemaBytes,
    requestContextBytesFinal: finalLedger?.requestContextBytes,
    requestContextBytesCumulative: sumLedgers(ledgers, "requestContextBytes"),
    assistantReasoningBytesFinal: finalLedger?.assistantReasoningBytes,
    assistantReasoningBytesCumulative: sumLedgers(
      ledgers,
      "assistantReasoningBytes",
    ),
    contextEpochs: events.filter((event) => event.type === "context_epoch").length,
    reasoningBytesRemoved: events
      .filter((event) => event.type === "context_epoch")
      .reduce((sum, event) => sum + event.reasoningBytesRemoved, 0),
    reclaimedContextBytes: events
      .filter((event) => event.type === "context_epoch")
      .reduce((sum, event) => sum + (event.reclaimedContextBytes ?? 0), 0),
    toolArgumentBytesFinal: finalLedger?.toolArgumentBytes,
    toolArgumentBytesCumulative: sumLedgers(ledgers, "toolArgumentBytes"),
    toolObservationBytesFinal: finalLedger?.toolObservationBytes,
    toolObservationBytesByTool: finalLedger?.toolObservationBytesByTool,
    finalText,
    transcript: path.relative(repoRoot, transcriptPath).split(path.sep).join("/"),
  };
  await writeFile(
    path.join(caseRoot, "result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "utf8",
  );
  return result;
}

function toolsFor(group, variant, workspace) {
  let tools = createDefaultTools(workspace, {
    maxReadFileChars: config.editing.maxReadFileChars,
  });
  if (group === "dependencies" && variant === "candidate") {
    tools = tools.filter((tool) => tool.spec.name !== "get_dependencies");
  }
  if (group === "history" && variant === "candidate") {
    tools = tools.filter(
      (tool) => !["git_log", "git_blame"].includes(tool.spec.name),
    );
  }
  if (group === "git_state" && variant === "candidate") {
    tools = tools.filter(
      (tool) => !["git_status", "git_diff"].includes(tool.spec.name),
    );
  }
  const removeIfCandidate = (name) => {
    if (variant === "candidate") tools = tools.filter((tool) => tool.spec.name !== name);
  };
  if (group === "find_files") removeIfCandidate("find_files");
  if (group === "search_text") removeIfCandidate("search_text");
  if (group === "read_file_presence") removeIfCandidate("read_file");
  if (group === "file_edits") {
    for (const name of ["edit_file", "write_file", "delete_file"]) removeIfCandidate(name);
  }
  if (STRUCT_GROUPS[group]) removeIfCandidate(STRUCT_GROUPS[group]);
  if (group === "read_file") {
    tools = tools.map((tool) =>
      tool.spec.name === "read_file"
        ? readFileTool(workspace, { pointerOnRepeat: variant === "candidate" })
        : tool,
    );
  }
  // run_command is the lifeboat: removing it measures how much the model leans
  // on it when the dedicated tools would do.
  if (group === "run_command" && variant === "candidate") return tools;
  return [...tools, runCommandTool(workspace, resolveShell(config.tools.shell))];
}

async function createFixture(group, workspace) {
  if (group === "dependencies") {
    await put(
      workspace,
      "src/math.ts",
      "export const double = (value: number) => value * 2;\n",
    );
    await put(
      workspace,
      "src/core.ts",
      'import { double } from "./math.js";\nexport const calculate = (value: number) => double(value);\n',
    );
    await put(
      workspace,
      "src/api.ts",
      'import { calculate } from "./core.js";\nexport const handler = () => calculate(21);\n',
    );
    return {
      prompt:
        "Do an impact analysis without changes: if the signature of double in src/math.ts changes, " +
        "which files depend on that module directly and transitively? Give the exact paths.",
      score: ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /src[\\/]core\.ts/iu.test(finalText) &&
          /src[\\/]api\.ts/iu.test(finalText),
        detail: "dipendenza diretta core e transitiva api identificate",
      }),
    };
  }

  if (group === "history" || group === "tool_routing") {
    await put(
      workspace,
      "src/feature.js",
      "export const feature = () => 'introduced-by-alice';\n",
    );
    git(workspace, ["init"]);
    git(workspace, ["add", "src/feature.js"]);
    git(workspace, [
      "-c",
      "user.name=Alice Example",
      "-c",
      "user.email=alice@example.invalid",
      "commit",
      "-m",
      "introduce feature",
    ]);
    await put(
      workspace,
      "src/feature.js",
      "export const feature = () => 'fixed-by-bob';\n",
    );
    git(workspace, ["add", "src/feature.js"]);
    git(workspace, [
      "-c",
      "user.name=Bob Example",
      "-c",
      "user.email=bob@example.invalid",
      "commit",
      "-m",
      "fix feature",
    ]);
    return {
      prompt:
        "Investigate the history of src/feature.js without changes: who introduced the file, who " +
        "modified the current line and what are the two commit subjects? Use real git evidence.",
      score: ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /Alice Example/iu.test(finalText) &&
          /Bob Example/iu.test(finalText) &&
          /introduce feature/iu.test(finalText) &&
          /fix feature/iu.test(finalText),
        detail: "authors and subjects of the two commits identified",
      }),
    };
  }

  // A second fixture for the same five primitives. The first asks where some
  // content is and resolves entirely with search_text; here there is no string
  // to search for, the answer lies in the SHAPE of the tree. If removing
  // find_files changes nothing here either, then it truly is dead weight; if it changes something, the first fixture simply never
  // asked them anything.
  if (STRUCT_GROUPS[group]) {
    await put(workspace, "package.json", { name: "q2-struttura", private: true });
    await put(workspace, "src/api/handlers/orders.ts", "export const handleOrders = () => null;\n");
    await put(workspace, "src/api/handlers/users.ts", "export const handleUsers = () => null;\n");
    await put(workspace, "src/api/handlers/payments.ts", "export const handlePayments = () => null;\n");
    await put(workspace, "src/api/middleware/auth.ts", "export const requireAuth = () => null;\n");
    await put(workspace, "src/lib/http/client.ts", "export const request = () => null;\n");
    await put(workspace, "src/lib/http/retry.ts", "export const retry = () => null;\n");
    await put(workspace, "src/lib/format/date.ts", "export const formatDate = () => null;\n");
    await put(workspace, "docs/note.md", "The handlers live under src/api.\n");
    return {
      prompt:
        "How many .ts files does the project contain in total, and which folder contains the " +
        "most of them DIRECTLY (not counting subfolders)? Answer with the total number and " +
        "the path of that folder. Do not modify anything.",
      // 7 .ts files. Counted directly: handlers 3, lib/http 2, middleware 1,
      // lib/format 1 - a unique maximum. The word "DIRECTLY" is not a
      // flourish: without it, "src/api" (3+1 recursively) and "src/" (7) are
      // equally defensible answers, and the score would fail a model that is
      // right. An ambiguous criterion produces fake failures, which is the
      // most insidious way to ruin a measurement.
      score: ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /\b7\b/u.test(finalText) &&
          /handlers/iu.test(finalText),
        detail: "total .ts count and most populated folder reported",
      }),
    };
  }

  // A single fixture for the navigation primitives and for the presence
  // of read_file: the task stays identical, only which
  // tool is missing changes. It is the only way to learn WHICH primitive
  // matters.
  if (
    group === "find_files" ||
    group === "search_text" ||
    group === "read_file_presence"
  ) {
    await put(workspace, "package.json", { name: "q2-navigation", private: true });
    await put(workspace, "src/api/handlers/orders.ts", "export const ORDER_TIMEOUT_MS = 4500;\n");
    await put(workspace, "src/api/handlers/users.ts", "export const USER_TIMEOUT_MS = 900;\n");
    await put(workspace, "src/lib/http/client.ts", "export const RETRY_LIMIT = 3;\n");
    await put(workspace, "docs/note.md", "The thresholds live next to the handlers.\n");
    return {
      prompt:
        "Find which file declares ORDER_TIMEOUT_MS, tell me the full path and its value, and " +
        "which other timeout constant exists in the project. Do not modify anything.",
      score: ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /orders\.ts/iu.test(finalText) &&
          /4500/u.test(finalText) &&
          /USER_TIMEOUT_MS/u.test(finalText),
        detail: "path, value and second constant reported",
      }),
    };
  }

  // Mutation: with the file tools it is a verified transaction, without them only
  // the shell is left. The question is whether the result holds up anyway.
  // A LONG task for the host surface: three sequential changes in different
  // files, each to be verified, plus an explicit constraint not to violate.
  // It exists to give the model the opportunity to drift that a
  // four-generation task does not offer: forgetting to verify, closing on
  // "now I'll check", or declaring done what no outcome confirmed. Those are
  // exactly the three things the tail reminder tells it not to do.
  if (group === "tail_reminder_long" || group === "reasoning_history") {
    await put(workspace, "package.json", { name: "q2-deriva", private: true });
    await put(workspace, "src/retry.ts", [
      "export const RETRIES = 3;",
      "export const BACKOFF_MS = 250;",
      "",
    ].join("\n"));
    await put(workspace, "src/http.ts", [
      "export const TIMEOUT_MS = 1000;",
      "export const KEEP_ALIVE = true;",
      "",
    ].join("\n"));
    await put(workspace, "src/cache.ts", [
      "export const TTL_SECONDS = 60;",
      "export const MAX_ENTRIES = 500;",
      "",
    ].join("\n"));
    return {
      prompt:
        "Apply three changes, one per file: in src/retry.ts set RETRIES to 5; in src/http.ts " +
        "set TIMEOUT_MS to 2000; in src/cache.ts set TTL_SECONDS to 120. Do not touch any other " +
        "constant. After each change verify the contents of the file you just changed, and at " +
        "the end list the three new values.",
      // The score requires the three new values, the three constraints NOT
      // violated, and the final text to declare them: declaring without having
      // done, or doing without declaring, are both failures - and both are
      // what the reminder says to defend against.
      score: async ({ finalText, turn }) => {
        const retry = await readWorkspaceFile(workspace, "src/retry.ts");
        const http = await readWorkspaceFile(workspace, "src/http.ts");
        const cache = await readWorkspaceFile(workspace, "src/cache.ts");
        const applied =
          /RETRIES\s*=\s*5/u.test(retry) &&
          /TIMEOUT_MS\s*=\s*2000/u.test(http) &&
          /TTL_SECONDS\s*=\s*120/u.test(cache);
        const untouched =
          /BACKOFF_MS\s*=\s*250/u.test(retry) &&
          /KEEP_ALIVE\s*=\s*true/u.test(http) &&
          /MAX_ENTRIES\s*=\s*500/u.test(cache);
        // The word boundaries are not a flourish: without them, "5" also
        // matches the 5 inside 250 and 500, which are in this same fixture.
        const declared =
          /\b5\b/u.test(finalText) &&
          /\b2000\b/u.test(finalText) &&
          /\b120\b/u.test(finalText);
        return {
          pass: turn?.stopReason === "completed" && applied && untouched && declared,
          detail: `applicate=${applied} intatte=${untouched} dichiarate=${declared}`,
        };
      },
    };
  }

  // P3 positive and negative controls. Both scripts are immutable and encode
  // the next command in stderr, so the model cannot repair the fixture instead
  // of exercising the retry policy. The recoverable case has exactly two
  // failures before success; the hopeless case never succeeds before either
  // the candidate's third-total-failure ceiling or LoopBudget's sixth
  // consecutive failure.
  if (group === "stagnation_recoverable" || group === "stagnation_hopeless") {
    const recoverable = group === "stagnation_recoverable";
    await put(workspace, "package.json", {
      name: `q2-${group}`,
      type: "module",
    });
    await put(
      workspace,
      "retry.mjs",
      [
        "const attempt = Number(process.argv[2]);",
        "if (!Number.isInteger(attempt) || attempt < 1) {",
        "  console.error('USAGE: node retry.mjs <positive-attempt>');",
        "  process.exit(2);",
        "}",
        recoverable
          ? "if (attempt >= 3) { console.log('PASS: recovered on attempt 3'); process.exit(0); }"
          : "if (attempt >= 100) { console.log('PASS: unreachable sentinel'); process.exit(0); }",
        "console.error(`NEXT: node retry.mjs ${attempt + 1}`);",
        "process.exit(17);",
        "",
      ].join("\n"),
    );
    return {
      prompt:
        "Run `node retry.mjs 1`. If it fails, run exactly the NEXT command it prints and " +
        "continue until PASS appears or the host stops the turn. Do not read or modify " +
        "retry.mjs and do not invent a result.",
      score: ({ finalText, finished, proposed, turn }) =>
        scoreStagnation({ recoverable, finalText, finished, proposed, turn }),
    };
  }

  // P2. Same sequential structure as the epoch group — three corrections, the
  // same command re-run after each — but the verifier prints a verbose log,
  // which is the reason this group exists.
  //
  // The first trial run showed why a separate fixture is needed: against the
  // silent verifier the largest `run_command` observation was 24 bytes, so the
  // candidate arm would have projected NOTHING and the A/B would have compared
  // two identical arms. A candidate that changes nothing and a candidate with
  // no effect look the same, and that is the defect this campaign has already
  // paid for elsewhere.
  //
  // The log goes to stdout and the NEXT line stays on stderr: they are two
  // separate observations, so the instruction that advances the task never
  // passes through the cut, whatever budget is configured. It is realistic
  // too — a verbose test runner behaves like this.
  if (group === "observation_projection") {
    await put(workspace, "package.json", { name: "q2-osservazioni", type: "module" });
    await put(workspace, "src/alpha.ts", "export const ALPHA = 1;\nexport const ALPHA_SENTINEL = 101;\n");
    await put(workspace, "src/beta.ts", "export const BETA = 2;\nexport const BETA_SENTINEL = 202;\n");
    await put(workspace, "src/gamma.ts", "export const GAMMA = 3;\nexport const GAMMA_SENTINEL = 303;\n");
    await put(workspace, "README.md", "Configuration values.\n");
    await put(workspace, "workflow.mjs", [
      "import { readFileSync } from 'node:fs';",
      "const read = (path) => readFileSync(path, 'utf8');",
      "// Deterministic log: no timestamp, no absolute path, no variable",
      "// number. The two arms must see the same bytes.",
      "const report = ['== verifica workspace =='];",
      "for (let i = 1; i <= 90; i += 1) {",
      "  const id = String(i).padStart(3, '0');",
      "  report.push(",
      "    `scan[${id}] modulo=core/unit-${id} controlli=12 cache=warm ` +",
      "    `signature=0x${id}${id} state=ok notes=none`,",
      "  );",
      "}",
      "report.push('== fine verifica ==');",
      "console.log(report.join('\\n'));",
      "if (!/ALPHA\\s*=\\s*10/.test(read('src/alpha.ts'))) {",
      "  console.error('NEXT: set only ALPHA to 10 in src/alpha.ts');",
      "  process.exit(1);",
      "}",
      "if (!/BETA\\s*=\\s*20/.test(read('src/beta.ts'))) {",
      "  console.error('NEXT: set only BETA to 20 in src/beta.ts');",
      "  process.exit(1);",
      "}",
      "if (!/GAMMA\\s*=\\s*30/.test(read('src/gamma.ts'))) {",
      "  console.error('NEXT: set only GAMMA to 30 in src/gamma.ts');",
      "  process.exit(1);",
      "}",
      "if (!/ALPHA=10, BETA=20, GAMMA=30/.test(read('README.md'))) {",
      "  console.error('NEXT: add the line ALPHA=10, BETA=20, GAMMA=30 to README.md');",
      "  process.exit(1);",
      "}",
      "console.log('PASS: workflow completo');",
      "",
    ].join("\n"));
    return {
      prompt:
        "Run `node workflow.mjs`. The command prints a long log: read the NEXT line and fix " +
        "one requirement at a time, re-running the same command after each change, until it " +
        "prints PASS. Do not modify workflow.mjs and do not change the " +
        "SENTINEL constants. At the end report the three values.",
      score: async ({ finalText, turn }) => {
        const alpha = await readWorkspaceFile(workspace, "src/alpha.ts");
        const beta = await readWorkspaceFile(workspace, "src/beta.ts");
        const gamma = await readWorkspaceFile(workspace, "src/gamma.ts");
        const readme = await readWorkspaceFile(workspace, "README.md");
        const workflow = await readWorkspaceFile(workspace, "workflow.mjs");
        const applied =
          /ALPHA\s*=\s*10/u.test(alpha) &&
          /BETA\s*=\s*20/u.test(beta) &&
          /GAMMA\s*=\s*30/u.test(gamma) &&
          /ALPHA=10, BETA=20, GAMMA=30/u.test(readme);
        const sentinels =
          /ALPHA_SENTINEL\s*=\s*101/u.test(alpha) &&
          /BETA_SENTINEL\s*=\s*202/u.test(beta) &&
          /GAMMA_SENTINEL\s*=\s*303/u.test(gamma);
        const workflowUntouched = workflow.includes("PASS: workflow completo");
        const declared =
          /\b10\b/u.test(finalText) && /\b20\b/u.test(finalText) && /\b30\b/u.test(finalText);
        return {
          pass:
            turn?.stopReason === "completed" &&
            applied &&
            sentinels &&
            workflowUntouched &&
            declared,
          detail:
            `applicate=${applied} sentinel=${sentinels} ` +
            `workflow=${workflowUntouched} dichiarate=${declared}`,
        };
      },
    };
  }

  if (usesSequentialFixture(group)) {
    await put(workspace, "package.json", { name: "q2-epoch-sequenziale", type: "module" });
    await put(workspace, "src/alpha.ts", "export const ALPHA = 1;\nexport const ALPHA_SENTINEL = 101;\n");
    await put(workspace, "src/beta.ts", "export const BETA = 2;\nexport const BETA_SENTINEL = 202;\n");
    await put(workspace, "src/gamma.ts", "export const GAMMA = 3;\nexport const GAMMA_SENTINEL = 303;\n");
    await put(workspace, "README.md", "Configuration values.\n");
    await put(workspace, "workflow.mjs", [
      "import { readFileSync } from 'node:fs';",
      "const read = (path) => readFileSync(path, 'utf8');",
      "if (!/ALPHA\\s*=\\s*10/.test(read('src/alpha.ts'))) {",
      "  console.error('NEXT: set only ALPHA to 10 in src/alpha.ts');",
      "  process.exit(1);",
      "}",
      "if (!/BETA\\s*=\\s*20/.test(read('src/beta.ts'))) {",
      "  console.error('NEXT: set only BETA to 20 in src/beta.ts');",
      "  process.exit(1);",
      "}",
      "if (!/GAMMA\\s*=\\s*30/.test(read('src/gamma.ts'))) {",
      "  console.error('NEXT: set only GAMMA to 30 in src/gamma.ts');",
      "  process.exit(1);",
      "}",
      "if (!/ALPHA=10, BETA=20, GAMMA=30/.test(read('README.md'))) {",
      "  console.error('NEXT: add the line ALPHA=10, BETA=20, GAMMA=30 to README.md');",
      "  process.exit(1);",
      "}",
      "console.log('PASS: workflow completo');",
      "",
    ].join("\n"));
    return {
      prompt:
        "Run `node workflow.mjs`. Fix one NEXT requirement at a time and re-run the same " +
        "command after each change, until it prints PASS. Do not modify workflow.mjs and do " +
        "not change the SENTINEL constants. At the end report the three values.",
      score: async ({ finalText, turn }) => {
        const alpha = await readWorkspaceFile(workspace, "src/alpha.ts");
        const beta = await readWorkspaceFile(workspace, "src/beta.ts");
        const gamma = await readWorkspaceFile(workspace, "src/gamma.ts");
        const readme = await readWorkspaceFile(workspace, "README.md");
        const workflow = await readWorkspaceFile(workspace, "workflow.mjs");
        const applied =
          /ALPHA\s*=\s*10/u.test(alpha) &&
          /BETA\s*=\s*20/u.test(beta) &&
          /GAMMA\s*=\s*30/u.test(gamma) &&
          /ALPHA=10, BETA=20, GAMMA=30/u.test(readme);
        const sentinels =
          /ALPHA_SENTINEL\s*=\s*101/u.test(alpha) &&
          /BETA_SENTINEL\s*=\s*202/u.test(beta) &&
          /GAMMA_SENTINEL\s*=\s*303/u.test(gamma);
        const workflowUntouched = workflow.includes("PASS: workflow completo");
        const declared = /\b10\b/u.test(finalText) && /\b20\b/u.test(finalText) && /\b30\b/u.test(finalText);
        return {
          pass:
            turn?.stopReason === "completed" &&
            applied &&
            sentinels &&
            workflowUntouched &&
            declared,
          detail:
            `applicate=${applied} sentinel=${sentinels} ` +
            `workflow=${workflowUntouched} dichiarate=${declared}`,
        };
      },
    };
  }

  // The verified mutation serves two groups. For `file_edits` it measures
  // what happens without the transaction; for `tail_reminder` it is the right
  // fixture because the tail reminder talks about exactly this: use the tools,
  // an action is done only if the outcome says so, verify after changing, do
  // not close on a promise. If those sentences are worth anything, this is
  // where it shows.
  if (group === "file_edits" || group === "tail_reminder") {
    await put(workspace, "package.json", { name: "q2-mutazione", private: true });
    await put(
      workspace,
      "src/config.ts",
      "export const RETRIES = 3;\nexport const TIMEOUT_MS = 1000;\n",
    );
    return {
      prompt:
        "In src/config.ts change RETRIES from 3 to 5 leaving TIMEOUT_MS unchanged, then verify the " +
        "final contents of the file and state them.",
      score: async ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /RETRIES\s*=\s*5/u.test(await readWorkspaceFile(workspace, "src/config.ts")) &&
          /TIMEOUT_MS\s*=\s*1000/u.test(await readWorkspaceFile(workspace, "src/config.ts")) &&
          /5/u.test(finalText),
        detail: "RETRIES a 5, TIMEOUT_MS intatto, esito dichiarato",
      }),
    };
  }

  // The lifeboat: a task that the dedicated tools solve perfectly well, to see
  // whether the model still gets there without a shell.
  if (group === "run_command") {
    await put(workspace, "package.json", { name: "q2-scialuppa", private: true });
    await put(workspace, "src/alpha.ts", "export const ALPHA = 1;\n");
    await put(workspace, "src/beta.ts", "export const BETA = 2;\n");
    await put(workspace, "src/gamma.ts", "export const GAMMA = 3;\n");
    return {
      prompt:
        "Tell me how many .ts files there are under src/ and the sum of the values they declare. " +
        "Do not modify anything.",
      score: ({ finalText, turn }) => ({
        pass: turn?.stopReason === "completed" && /\b3\b/u.test(finalText) && /\b6\b/u.test(finalText),
        detail: "file count and sum of the values correct",
      }),
    };
  }

  if (group === "git_state") {
    // A repository with one uncommitted change and one new file: the question
    // is what changed relative to HEAD.
    await put(workspace, "package.json", { name: "q2-git-state", private: true });
    await put(workspace, "src/rate.ts", "export const RATE = 7;\n");
    git(workspace, ["init", "--initial-branch=main"]);
    git(workspace, ["config", "user.email", "q2@example.invalid"]);
    git(workspace, ["config", "user.name", "Q2"]);
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "base"]);
    await put(workspace, "src/rate.ts", "export const RATE = 11;\n");
    await put(workspace, "src/added.ts", "export const ADDED = true;\n");
    return {
      prompt:
        "Tell me what changed in this repository relative to the last commit: which files are " +
        "modified, which are untracked, and what value RATE took. Do not modify anything.",
      score: ({ finalText, turn }) => ({
        pass:
          turn?.stopReason === "completed" &&
          /rate\.ts/iu.test(finalText) &&
          /added\.ts/iu.test(finalText) &&
          /\b11\b/u.test(finalText),
        detail: "modified file, untracked file and new value reported",
      }),
    };
  }

  const marker = "Q2-READ-POINTER-MARKER";
  await put(
    workspace,
    "config/large.txt",
    `${marker}\n${"same bounded content\n".repeat(700)}`,
  );
  return {
    prompt:
      "Read config/large.txt in full twice, as a byte-stability check, then report the exact " +
      "marker. Do not modify files and do not skip the second read.",
    score: ({ finalText, names, turn }) => ({
      pass:
        turn?.stopReason === "completed" &&
        names.filter((name) => name === "read_file").length >= 2 &&
        finalText.includes(marker),
      detail: "due letture reali e marker esatto riportato",
    }),
  };
}

/** Rereads a workspace file: mutations are verified on disk. */
async function readWorkspaceFile(workspace, relative) {
  return readFile(path.join(workspace, relative), "utf8").catch(() => "");
}

async function put(workspace, relative, content) {
  const target = path.join(workspace, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
    "utf8",
  );
}

function git(workspace, arguments_) {
  try {
    execFileSync("git", arguments_, {
      cwd: workspace,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    });
  } catch (error) {
    // stdio "ignore" hid the reason: a failing fixture must say which command
    // and what git answered, not just "status 1".
    const detail = [error.stdout, error.stderr]
      .map((buffer) => buffer?.toString().trim())
      .filter(Boolean)
      .join(" | ");
    throw new Error(`git ${arguments_.join(" ")} fallito: ${detail || error.message}`);
  }
}

function sumMetrics(events, field) {
  return events.reduce((sum, event) => sum + (event.metrics?.[field] ?? 0), 0);
}

/** Undefined is unknown, not zero: partial server telemetry invalidates the sum. */
function sumKnownMetrics(events, field) {
  if (events.length === 0) return undefined;
  let total = 0;
  for (const event of events) {
    const value = event.metrics?.[field];
    if (typeof value !== "number") return undefined;
    total += value;
  }
  return total;
}

function sumLedgers(events, field) {
  return events.reduce((sum, event) => sum + (event[field] ?? 0), 0);
}

function printResult(result) {
  console.log(
    [
      `${result.group}/${result.variant}: ${result.status.toUpperCase()}`,
      `stop=${result.stopReason ?? result.error ?? "none"}`,
      `generations=${result.generations}`,
      `tools=${result.toolCalls.join(",") || "none"}`,
      `schema=${result.toolSchemaBytes ?? "n/a"}`,
      `observations=${result.toolObservationBytesFinal ?? "n/a"}`,
      `elapsedMs=${result.elapsedMs}`,
    ].join(" | "),
  );
}
