/**
 * Turn orchestrator — the four-phase state machine from the README's Architecture section:
 * Intent (model proposes) -> Policy (host rules) -> Execute (adapter runs)
 * -> Verify (orchestrator checks the postcondition). Only a successful
 * verification makes an outcome "succeeded"; assistant text never mutates
 * workspace state.
 *
 * Supporting concerns live in ./turn/: the host contract types (options),
 * provider-bound message shaping (messages), the continuation heuristics
 * (continuation) and context-window management (context).
 */

import type { ChatMessage, ToolAdapter } from "@localharness/protocol";
import { PersistentPlan, UPDATE_PLAN_TOOL_NAME } from "./plan.js";
import { ContextHandoffController } from "./turn/contextHandoff.js";
import { ProviderExchange } from "./turn/providerExchange.js";
import { TurnExecution } from "./turn/turnExecution.js";
import type { OrchestratorOptions, TurnResult } from "./turn/options.js";
import { assertProjectableTools } from "./turn/observationProjection.js";
import {
  resolveRoutedToolNames,
  resolveVisibleToolNames,
} from "./turn/toolRouting.js";

export type {
  AcknowledgeWarningFn,
  BeforeExecuteFn,
  ConfirmFn,
  ContextEpochPolicy,
  ContextHandoffPolicy,
  ContextHandoffStyle,
  GenerateFn,
  GenerateResult,
  NormalizeArgumentsFn,
  OrchestratorOptions,
  PolicyFn,
  PrepareProviderMessagesFn,
  RecheckWarningsFn,
  ReviewOutcomeFn,
  ToolRoutingGroup,
  ToolRoutingPolicy,
  TurnResult,
} from "./turn/options.js";
export type {
  ObservationProjectionPolicy,
  ObservationProjectionResult,
} from "./turn/observationProjection.js";
export type { StagnationLimits } from "./turn/stagnation.js";
export type { LedgerEntry } from "./turn/warnings.js";
// WarningGate and userMessageContent stay internal: they are how the
// orchestrator does its job, not something a host composes. Whoever needs them
// inside core imports from the module that defines them.

export class TurnOrchestrator {
  private readonly toolsByName: Map<string, ToolAdapter>;
  private readonly provider: ProviderExchange;
  private readonly plan: PersistentPlan;
  private readonly history: ChatMessage[] = [];
  private readonly handoff: ContextHandoffController;
  /**
   * Provider-visible tool names once routing is enabled; `undefined` keeps the
   * full catalog visible. Execution never reads this: the host registry stays
   * complete, so a hidden tool remains executable and reachable by name.
   *
   * Written exactly once per session (see resolveRouting) and never again. The
   * selection has to be identical for every generation, because re-shaping the
   * tool schema inside the reusable prefix invalidates the KV cache — the very
   * cost this feature exists to avoid.
   */
  private visibleToolNames: ReadonlySet<string> | undefined;

  /** Guards the single write above; false until the first turn resolves it. */
  private routingResolved = false;

  /**
   * Assemble the stable state of one chat session. Tool names are indexed once
   * to make lookup deterministic, while the system message becomes the first
   * history item and is never reconstructed from assistant-controlled text.
   */
  constructor(private readonly options: OrchestratorOptions) {
    if (options.tools.some((tool) => tool.spec.name === UPDATE_PLAN_TOOL_NAME)) {
      throw new Error(`${UPDATE_PLAN_TOOL_NAME} is reserved for the host-owned plan`);
    }
    this.plan = new PersistentPlan(options.transcript, options.initialPlan);
    this.toolsByName = new Map(options.tools.map((t) => [t.spec.name, t]));
    const planTool = this.plan.tool();
    this.toolsByName.set(planTool.spec.name, planTool);
    // Validate the WHOLE routing policy now — base allowlist and every group —
    // so a name the host does not register fails while the session is being
    // built rather than mid-task. The plan tool is already in the catalog at
    // this point, so an allowlist may name it like any other tool; omitting it
    // simply hides it.
    resolveVisibleToolNames(options.toolRouting, this.toolsByName.keys());
    // Same fail-fast rule for the observation budgets: a name the host does
    // not register would quietly compact nothing at all.
    assertProjectableTools(
      options.observationProjection,
      this.toolsByName.keys(),
    );
    this.provider = new ProviderExchange(options, this.history);
    if (options.systemMessage) {
      this.history.push({ role: "system", content: options.systemMessage });
    }
    if (options.initialHistory) {
      this.history.push(...options.initialHistory);
    }
    // Facts for a later handoff: the resumed requests now, and from here on
    // only transcript events this orchestrator did not start from.
    this.handoff = new ContextHandoffController(
      options.contextHandoff,
      options.initialHistory,
      options.transcript.all().at(-1)?.seq ?? -1,
    );
    // A resumed chat already owns its opening request. Seeding from it makes a
    // reopened session reproduce the catalog it originally advertised, instead
    // of deriving a different one from whatever the user types next and paying
    // a full re-prefill against a prefix the provider still has cached.
    const resumedSeed = this.history.find(
      (message) => message.role === "user" && typeof message.content === "string",
    )?.content;
    if (typeof resumedSeed === "string") this.resolveRouting(resumedSeed);
  }

  /**
   * Fix the provider-visible catalog for the whole session, once.
   *
   * Groups are chosen from the opening request only. Later turns cannot widen
   * or narrow the selection: the tool schema sits at the head of every prompt,
   * so changing it after generation 1 would invalidate the entire reusable
   * prefix — a measured cost of tens of thousands of re-processed tokens (an
   * A/B run on transaction receipts) against a few hundred bytes of schema.
   */
  private resolveRouting(seedText: string): void {
    if (this.routingResolved) return;
    this.routingResolved = true;
    const resolved = resolveRoutedToolNames(
      this.options.toolRouting,
      this.toolsByName.keys(),
      seedText,
    );
    this.visibleToolNames = resolved.visible;
    if (resolved.visible === undefined) return;
    // Audit only, and content-free: group names come from the profile, never
    // from the message that activated them.
    this.options.transcript.append({
      type: "tool_routing_resolved",
      catalogToolCount: this.toolsByName.size,
      visibleToolCount: resolved.visible.size,
      activatedGroups: [...resolved.activatedGroups],
    });
  }

  /**
   * Drive one human turn until the model finishes or the host stops it. Each
   * generation may propose tools and therefore cause another generation, but
   * every iteration passes through the same policy, execution, verification
   * and budget gates. A host stop intentionally denies the model a ceremonial
   * closing response: the audit trail, not persuasive prose, owns the outcome.
   *
   * `signal` is the user's Stop control, and it reaches three places with one
   * meaning: before a generation, between tool calls, and inside the adapter
   * that is currently running. A read-only adapter abandons its work at the
   * next checkpoint and a command kills its process tree; both report
   * CANCELLED, which becomes a `cancelled` outcome rather than a failure.
   * A transactional mutation is the deliberate exception — once its commit
   * has begun it finishes or rolls back, because a half-applied patch is a
   * worse answer to Stop than a short wait.
   */
  async runTurn(
    userText: string,
    images?: readonly string[],
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    // Before the first generation of the session, never after: from here on
    // the catalog is frozen for every turn this orchestrator serves.
    this.resolveRouting(userText);
    return this.execution().run(userText, images, signal);
  }

  /**
   * Compact the conversation between turns (`/compact [focus]`): the model
   * writes a detailed summary, which replaces the history together with the
   * most recent messages and the current text of recently used files. It
   * works whether or not the profile enabled automatic handoffs, and leaves
   * the session as a transcript replay would rebuild it. Stop cancels it,
   * and a cancelled compaction changes nothing.
   */
  async compact(
    focus?: string,
    signal?: AbortSignal,
  ): Promise<{ compacted: boolean; detail: string }> {
    return this.execution().compact(focus, signal);
  }

  private execution(): TurnExecution {
    return new TurnExecution({
      options: this.options,
      toolsByName: this.toolsByName,
      visibleToolNames: this.visibleToolNames,
      plan: this.plan,
      history: this.history,
      provider: this.provider,
      handoff: this.handoff,
    });
  }
}
