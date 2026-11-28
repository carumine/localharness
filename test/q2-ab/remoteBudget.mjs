#!/usr/bin/env node
/**
 * The remote-spend guard (P5), so "use the paid endpoint sparingly" is a
 * mechanism rather than an intention.
 *
 * Every rule below is one line of the written procedure turned into something
 * the runner enforces. The procedure exists because remote generation costs
 * real money per call and the GPU belongs to the user: the failure it guards
 * against is not malice, it is a full 15-task benchmark started against a paid
 * endpoint by someone who meant to run one discriminating case.
 *
 * - A local endpoint is not gated at all. Nothing here should make a CPU or
 *   localhost run harder, or people will start passing the flags by habit and
 *   the guard will mean nothing when it matters.
 * - A remote endpoint requires an EXPLICIT authorization string. Not a boolean
 *   flag: whoever runs it has to write down who approved the spend and why,
 *   and that sentence lands in the report next to the numbers it paid for.
 * - Every ceiling is mandatory and has no default. A default budget is a
 *   budget nobody chose, which is exactly the thing being prevented.
 * - More than one task needs a second, separate acknowledgement, because the
 *   procedure says to inspect the transcript, diff and verifier of the first
 *   case before starting another one.
 * - Generation/token ceilings are checked after every provider response and
 *   before the next one; task and timeout ceilings are checked after each case.
 *   The report is still written: a campaign that stopped early is evidence,
 *   not a lost run.
 *
 *   node test/q2-ab/remoteBudget.mjs --selftest
 */

import { fileURLToPath } from "node:url";

const PROCEDURE = [
  "A remote endpoint costs money per call. The runner refuses to start until the",
  "budget is stated explicitly:",
  "",
  "  --remote-authorized <who approved this spend, and why>",
  "  --remote-max-tasks <n>          hard ceiling on cases in this campaign",
  "  --remote-max-generations <n>    total generations across the campaign",
  "  --remote-max-tokens <n>         total prompt+completion tokens",
  "  --remote-case-timeout-ms <n>    per-case wall-clock timeout, enforced",
  "  --remote-multi-task-reviewed    required only when --remote-max-tasks > 1",
  "",
  "Run every static, unit and simulated E2E check on CPU first. Then pick ONE",
  "short discriminating task that exercises exactly the change, and inspect its",
  "transcript, diff and verifier before authorizing a second one.",
].join("\n");

export class RemoteBudgetError extends Error {
  constructor(message) {
    super(`${message}\n\n${PROCEDURE}`);
    this.name = "RemoteBudgetError";
  }
}

function positiveInteger(value, flag) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new RemoteBudgetError(`${flag} must be a positive integer`);
  }
  return parsed;
}

/**
 * Decide whether this campaign may start, and under which ceilings.
 *
 * Returns undefined for a local endpoint — the caller then runs exactly as it
 * always did. For a remote endpoint it returns the budget or throws, never
 * "sensible defaults".
 */
export function planRemoteCampaign({ endpointKind, plannedCases, flags }) {
  if (endpointKind !== "remote") return undefined;
  const authorization = flags.authorization;
  if (typeof authorization !== "string" || authorization.trim() === "") {
    throw new RemoteBudgetError(
      "this endpoint is remote and no authorization was given",
    );
  }
  const maxTasks = positiveInteger(flags.maxTasks, "--remote-max-tasks");
  const maxGenerations = positiveInteger(
    flags.maxGenerations,
    "--remote-max-generations",
  );
  const maxTokens = positiveInteger(flags.maxTokens, "--remote-max-tokens");
  const caseTimeoutMs = positiveInteger(
    flags.caseTimeoutMs,
    "--remote-case-timeout-ms",
  );
  if (maxTasks > 1 && flags.multiTaskReviewed !== true) {
    throw new RemoteBudgetError(
      `--remote-max-tasks is ${maxTasks}: the procedure asks for the first case to be ` +
        "inspected before a second one starts, so this needs --remote-multi-task-reviewed",
    );
  }
  if (plannedCases > maxTasks) {
    throw new RemoteBudgetError(
      `this campaign would run ${plannedCases} cases against a remote endpoint, ` +
        `above the authorized --remote-max-tasks=${maxTasks}`,
    );
  }
  return {
    authorization: authorization.trim(),
    maxTasks,
    maxGenerations,
    maxTokens,
    caseTimeoutMs,
    plannedCases,
  };
}

/**
 * Running total of what the campaign has spent.
 *
 * Kept separate from the budget itself so the ceilings cannot be edited by the
 * thing that spends against them. `stopReason` is checked after every case:
 * one case can overshoot a ceiling, and the campaign then ends rather than
 * continuing to overshoot it.
 */
export class RemoteSpendLedger {
  constructor(budget) {
    this.budget = budget;
    this.cases = 0;
    this.generations = 0;
    this.tokens = 0;
    this.timedOutCases = 0;
    this.generationsWithUnknownTokens = 0;
  }

  /** Refuse a provider call that would begin beyond an exhausted ceiling. */
  beforeGeneration() {
    if (!this.budget) return undefined;
    if (this.generationsWithUnknownTokens > 0) {
      return "provider omitted token usage: inspect the completed response before spending more";
    }
    if (this.generations >= this.budget.maxGenerations) {
      return `generation ceiling reached (${this.generations}/${this.budget.maxGenerations})`;
    }
    if (this.tokens >= this.budget.maxTokens) {
      return `token ceiling reached (${this.tokens}/${this.budget.maxTokens})`;
    }
    return undefined;
  }

  /** Account one response as soon as the provider returns its usage. */
  recordGeneration(metrics = {}) {
    this.generations += 1;
    const reportedTotal = metrics.totalTokens;
    const prompt = metrics.promptTokens;
    const completion = metrics.completionTokens;
    const total =
      Number.isFinite(reportedTotal) && reportedTotal >= 0
        ? reportedTotal
        : Number.isFinite(prompt) && prompt >= 0 &&
            Number.isFinite(completion) && completion >= 0
          ? prompt + completion
          : undefined;
    if (total === undefined) this.generationsWithUnknownTokens += 1;
    else this.tokens += total;
    return this;
  }

  /** Record one finished case, whatever its verdict. */
  recordCase(result = {}) {
    this.cases += 1;
    if (result.timedOut === true) this.timedOutCases += 1;
    return this;
  }

  /** Why the campaign must stop now, or undefined when it may continue. */
  stopReason() {
    if (!this.budget) return undefined;
    if (this.cases >= this.budget.maxTasks) {
      return `authorized task ceiling reached (${this.cases}/${this.budget.maxTasks})`;
    }
    const generationStop = this.beforeGeneration();
    if (generationStop) return generationStop;
    if (this.timedOutCases > 0) {
      return `a case hit the ${this.budget.caseTimeoutMs} ms timeout: inspect it before spending more`;
    }
    return undefined;
  }

  /** The spend record that belongs in the report, next to the numbers. */
  snapshot() {
    return {
      authorization: this.budget?.authorization,
      maxTasks: this.budget?.maxTasks,
      maxGenerations: this.budget?.maxGenerations,
      maxTokens: this.budget?.maxTokens,
      caseTimeoutMs: this.budget?.caseTimeoutMs,
      cases: this.cases,
      generations: this.generations,
      tokens: this.tokens,
      timedOutCases: this.timedOutCases,
      generationsWithUnknownTokens: this.generationsWithUnknownTokens,
    };
  }
}

// --- self-test -------------------------------------------------------------

function selftest() {
  const failures = [];
  let checked = 0;
  const check = (name, actual, expected) => {
    checked += 1;
    if (actual !== expected) failures.push(`${name}: expected ${expected}, got ${actual}`);
  };
  const throws = (name, fn) => {
    checked += 1;
    try {
      fn();
      failures.push(`${name}: expected RemoteBudgetError, nothing was thrown`);
    } catch (error) {
      if (!(error instanceof RemoteBudgetError)) {
        failures.push(`${name}: expected RemoteBudgetError, got ${error}`);
      }
    }
  };

  const full = {
    authorization: "user approved one discriminating case",
    maxTasks: 1,
    maxGenerations: 40,
    maxTokens: 200_000,
    caseTimeoutMs: 600_000,
  };

  check(
    "local endpoints are never gated",
    planRemoteCampaign({ endpointKind: "local", plannedCases: 30, flags: {} }),
    undefined,
  );
  throws("remote without authorization", () =>
    planRemoteCampaign({ endpointKind: "remote", plannedCases: 1, flags: {} }),
  );
  throws("remote without ceilings", () =>
    planRemoteCampaign({
      endpointKind: "remote",
      plannedCases: 1,
      flags: { authorization: "ok" },
    }),
  );
  throws("a zero ceiling is not a ceiling", () =>
    planRemoteCampaign({
      endpointKind: "remote",
      plannedCases: 1,
      flags: { ...full, maxGenerations: 0 },
    }),
  );
  throws("more cases than authorized", () =>
    planRemoteCampaign({ endpointKind: "remote", plannedCases: 2, flags: full }),
  );
  throws("several tasks need a second acknowledgement", () =>
    planRemoteCampaign({
      endpointKind: "remote",
      plannedCases: 2,
      flags: { ...full, maxTasks: 2 },
    }),
  );
  check(
    "a fully authorized single case is allowed",
    planRemoteCampaign({ endpointKind: "remote", plannedCases: 1, flags: full })
      .maxTokens,
    200_000,
  );
  check(
    "an acknowledged multi-task campaign is allowed",
    planRemoteCampaign({
      endpointKind: "remote",
      plannedCases: 2,
      flags: { ...full, maxTasks: 2, multiTaskReviewed: true },
    }).maxTasks,
    2,
  );

  const budget = planRemoteCampaign({
    endpointKind: "remote",
    plannedCases: 2,
    flags: { ...full, maxTasks: 4, multiTaskReviewed: true },
  });
  const ledger = new RemoteSpendLedger(budget);
  check(
    "an untouched ledger does not stop anything",
    ledger.stopReason(),
    undefined,
  );
  for (let index = 0; index < 5; index += 1) {
    ledger.recordGeneration({ promptTokens: 200, completionTokens: 40 });
  }
  ledger.recordCase();
  check("a cheap case continues", ledger.stopReason(), undefined);
  for (let index = 0; index < 35; index += 1) {
    ledger.recordGeneration({ totalTokens: 0 });
  }
  ledger.recordCase();
  check(
    "the generation ceiling stops the campaign",
    ledger.stopReason()?.startsWith("generation ceiling reached"),
    true,
  );

  const tokenLedger = new RemoteSpendLedger(budget);
  tokenLedger.recordGeneration({ promptTokens: 199_000, completionTokens: 2_000 });
  tokenLedger.recordCase();
  check(
    "the token ceiling stops the campaign",
    tokenLedger.stopReason()?.startsWith("token ceiling reached"),
    true,
  );

  const timeoutLedger = new RemoteSpendLedger(budget);
  timeoutLedger.recordCase({ generations: 1, timedOut: true });
  check(
    "a timed-out case stops the campaign",
    timeoutLedger.stopReason()?.includes("timeout"),
    true,
  );

  const localLedger = new RemoteSpendLedger(undefined);
  localLedger.recordGeneration({ promptTokens: 10_000_000 });
  localLedger.recordCase();
  check("a local campaign is never stopped", localLedger.stopReason(), undefined);

  const exactGenerationLedger = new RemoteSpendLedger({
    ...budget,
    maxGenerations: 1,
  });
  check("the first authorized generation may start", exactGenerationLedger.beforeGeneration(), undefined);
  exactGenerationLedger.recordGeneration({ promptTokens: 10, completionTokens: 1 });
  check(
    "the next provider call is refused at the generation ceiling",
    exactGenerationLedger.beforeGeneration()?.startsWith("generation ceiling reached"),
    true,
  );
  const unknownUsageLedger = new RemoteSpendLedger(budget);
  unknownUsageLedger.recordGeneration({ promptTokens: 10 });
  check(
    "missing token usage fails closed before another provider call",
    unknownUsageLedger.beforeGeneration()?.startsWith("provider omitted token usage"),
    true,
  );

  if (failures.length > 0) {
    console.error(`remote budget selftest FAILED:\n  ${failures.join("\n  ")}`);
    return 1;
  }
  console.log(`remote budget selftest: ${checked} cases PASS`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--selftest")) process.exit(selftest());
  console.log(PROCEDURE);
}
