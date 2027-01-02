/**
 * Continue in a fresh context before the window fills.
 *
 * History compaction was removed (see turn/context.ts): eliding
 * old tool outputs left the model anchoring patches on text it remembered
 * rather than text it had observed, and the one task that never passed failed
 * exactly that way. A handoff differs on that point, by construction. Nothing
 * of the old conversation is carried over except a note in words — the model
 * is asked for no code and no file contents — and the facts the host recorded
 * itself: the user's requests and the files verified mutations changed. Every
 * file has to be read again before it is edited, and adapters that answer a
 * repeat read with a pointer to an earlier copy are told to forget it, so the
 * re-read serves the bytes.
 *
 * The cost is one generation for the note, against a prefix the provider
 * still has cached, and one prefill of a short prompt. It is paid at a safe
 * checkpoint, when the window is already close to the stop that would
 * otherwise end the turn — and in place of that stop when it is reached.
 *
 * One handoff is decided by the provider instead of the trigger. The trigger
 * is compared with the usage of the last generation, and a tool batch can add
 * more than what that left of the window: the next request is refused with
 * nothing measured past the trigger. That used to end the turn,
 * and every later turn was refused the same way, because the history that
 * did not fit was still the history. The refusal is now the measurement. The
 * note is asked against the history as the provider last accepted it, and
 * the host adds the calls whose results the model never read. For the rest
 * of that turn results are taken one at a time, so each is followed by a
 * generation the trigger can be compared with.
 *
 * A compaction (`style: "compact"`, and always for `/compact`) keeps more,
 * the way Claude Code does: a detailed summary in place of a 300-word note,
 * the most recent messages verbatim after it, and the current text of the
 * files used most recently. It does not bring back what failed in August:
 * the files it carries are read from disk at the moment of compaction, so
 * they are observed text and safe to patch against, and the summary is told
 * that any code it quotes is not. The messages kept verbatim are the newest,
 * the ones least likely to have gone stale.
 */

import type {
  ChatMessage,
  ContextHandoffEvent,
  PlanSnapshot,
  TranscriptEvent,
} from "@localharness/protocol";
import { CONTEXT_STOP_RATIO } from "./context.js";
import { TURN_GUARDS, handoffTriggerFor } from "../autotune.js";
import { messageText } from "./messages.js";
import type { ContextHandoffPolicy, ContextHandoffStyle } from "./options.js";

export const CONTEXT_HANDOFF_MIN_TRIGGER_RATIO = 0.25;
/** First line of every handoff message; also how replay and seeding find one. */
export const HANDOFF_MARKER = "[LocalHarness host: context handoff]";
/** First line of every compaction message. */
export const COMPACTION_MARKER = "[LocalHarness host: context compaction]";

/** Legacy defaults for manual compaction and option-driven callers. */
export const DEFAULT_KEEP_RECENT_RATIO = 0.1;
export const DEFAULT_RESTORE_RATIO = TURN_GUARDS.restoreRatio;
/** At most this many files are carried, however small (Claude Code keeps 5). */
export const MAX_RESTORED_FILES = 5;
/** A compaction summary is longer than a note, and still bounded. */
const MAX_SUMMARY_CHARS = 16_000;
const MAX_FOCUS_CHARS = 500;

const MAX_REQUESTS = 6;
/** Growth, as a share of the window, that rearms a fresh context started past the trigger. */
const REARM_GROWTH = 0.05;
const MAX_REQUEST_CHARS = 2_000;
/**
 * The first request is usually the task, and often the only statement of its
 * rules: it keeps up to this share of the window, in characters at
 * FIRST_REQUEST_CHARS_PER_TOKEN, instead of MAX_REQUEST_CHARS. A delegated task
 * of 9,250 characters cut at 2,000 lost every rule after its first, and the
 * model rebuilt the work on a design of its own.
 */
const FIRST_REQUEST_SHARE = 0.05;
/** Conservative: prose runs at 3.5-4 characters a token, so the share is not exceeded. */
const FIRST_REQUEST_CHARS_PER_TOKEN = 3;
/** Lines after a request's first carry this indent, so no line of a request opens a "## " section. */
const REQUEST_INDENT = "   ";
const MAX_FILES = 60;
/** Paths a command was seen to touch; fewer, because they are a hint. */
const MAX_OBSERVED_FILES = 20;
/** A handoff note is allowed 20 characters per word granted by the window. */
const NOTE_CHARS_PER_WORD = 20;
const NOTE_WINDOW_RATIO = 0.006;
const NOTE_WORD_ROUNDING = 50;
const MIN_NOTE_WORDS = 300;
const MAX_NOTE_WORDS = 1_200;
/** One generation's calls at most (see DEFAULT_MAX_TOOL_CALLS_PER_GENERATION). */
const MAX_UNSEEN_RESULTS = 16;
/** Enough of a call's arguments to recognise it; an edit carries whole files. */
const MAX_UNSEEN_ARGUMENT_CHARS = 160;

const REQUESTS_HEADING = "## The user's requests, in order";
const FILES_HEADING = "## Files changed so far (verified by the host)";
const OBSERVED_HEADING = "## Files that changed while commands ran (observed, not verified)";
const PLAN_HEADING = "## Plan at the handoff (recorded by the host)";
const UNSEEN_HEADING = "## Tool results you never saw";
const NOTE_HEADING = "## Handoff note from the previous context";
const SUMMARY_HEADING = "## Summary of the earlier conversation";
const FILES_NOW_HEADING = "## Current files (read from disk at the compaction)";
const CONTINUE_HEADING = "## Continue";
const HANDOFF_MAP_INSTRUCTION =
  "Map: every place that still has to change, one line each: path, function or line range, " +
  "and what to do there, plus the facts found while reading that the work depends on. " +
  "Whatever is missing here has to be searched for again.";
const COMMANDS_HEADING = "## Recent command outcomes (recorded by the host)";
const MAX_COMMANDS = 3;
const MAX_COMMAND_FILES = 20;
const MIN_READ_ONLY_FILES = 10;
/** The write-first instruction shared by handoff and compaction requests. */
const READ_ONLY_WRITE_INSTRUCTION =
  "The first step under Next must be to write, not to read: the first change of the map or, " +
  "when the request asks for a document, a plan, a report or an answer, that text, with what is " +
  "already established and every open point marked as not verified. What is still open is checked " +
  "after that, one point at a time, updating what was written.";

interface ReadOnlySeries {
  contextCount: number;
  fileCount: number;
  repeatedFiles: number;
}

interface CommandFact {
  command: string;
  status: string;
  verification: string;
  output: string;
  workspaceChangedAfter: boolean;
  /** Zero only for a command whose host verification observed exit code 0. */
  exitCode?: number;
  /** Paths observed to change after this command finished. */
  changedAfter?: string[];
  /** Paths known when this command finished; used for the unchanged list. */
  knownFiles?: string[];
  /** Paths not observed to change after the command, carried across handoffs. */
  unchangedAfter?: string[];
}

/** The current text of one workspace file, as the host read it. */
export interface RestoredFile {
  path: string;
  text: string;
}

/** What one replacement of the conversation is asked to be. */
export interface HandoffRequest {
  style: ContextHandoffStyle;
  /** The user asked for it: `/compact`, with an optional focus. */
  manual?: boolean;
  focus?: string;
}

/** What a compaction carries besides the summary. */
export interface CompactionCarry {
  restored: readonly RestoredFile[];
  /** Messages that follow the compaction message verbatim. */
  keptMessages: number;
}

/** The `/compact` focus, bounded and on one line. */
export function compactionFocus(focus: string | undefined): string | undefined {
  const trimmed = focus?.replace(/\s+/gu, " ").trim();
  return trimmed ? clip(trimmed, MAX_FOCUS_CHARS) : undefined;
}

/** The summary a compaction or the note a handoff carried, from its message. */
export function handoffSummaryOf(message: string): string | undefined {
  return sectionOf(message, SUMMARY_HEADING) ?? sectionOf(message, NOTE_HEADING);
}

/** True for a message a handoff or a compaction composed. */
export function isHandoffMessage(content: string): boolean {
  return content.startsWith(HANDOFF_MARKER) || content.startsWith(COMPACTION_MARKER);
}

/**
 * Raw tool-call encodings, as text. With tools withheld the provider parses
 * none of them, so a model that answers the request for a note by calling a
 * tool anyway hands back the call's markup as if it were prose.
 */
const TOOL_CALL_MARKUP = /<\/?tool_call\b|<function=|<\|tool_calls?\b|\[TOOL_CALLS\]/i;
/** "Goal:" or "Next:" opening a line, with the decoration models add to headings. */
const NOTE_HEADING_LINE = /(?:^|\n)[ \t#>*_-]*(?:Goal|Next)[ \t*_]*:/i;
/**
 * Any short "Label:" opening a line. A model that answers in the user's
 * language translates the headings too — "Obiettivo:", "Prossimi passi:" —
 * and a note is no less a note for that.
 */
const LABELLED_LINE = /(?:^|\n)[ \t#>*_-]*\p{L}[\p{L}' ]{1,30}[ \t*_]*:/gu;

/**
 * Why a model's answer cannot serve as the handoff note, or undefined when it
 * can. The reason is a clause that completes "that was not a usable note: …".
 *
 * A fresh context starts from this text and nothing else of the model's, so a
 * wrong one is worse than none. In one recorded run the first handoff
 * carried `<tool_call><function=read_file>…` as its note — the model had gone
 * on working instead of summarizing — and the fresh context was told to
 * "carry on from the next step in the note".
 */
export function handoffNoteProblem(note: string): string | undefined {
  if (TOOL_CALL_MARKUP.test(note)) {
    return "it is a tool call, and no tool can run during the handoff";
  }
  // The headings asked for, or at least the shape of them: what is being told
  // apart is a note from a model carrying on with the work ("Let me read
  // a.ts again"), not English from Italian.
  if (!NOTE_HEADING_LINE.test(note) && (note.match(LABELLED_LINE)?.length ?? 0) < 2) {
    return "it has none of the headings asked for";
  }
  return undefined;
}

/**
 * Words allowed in a handoff note for a context window. The note grows with
 * the window, rounded to a useful increment and bounded at both ends.
 */
export function handoffNoteWords(contextSize: number): number {
  if (Number.isNaN(contextSize) || contextSize <= 0) return MIN_NOTE_WORDS;
  const rounded = Math.round((contextSize * NOTE_WINDOW_RATIO) / NOTE_WORD_ROUNDING) * NOTE_WORD_ROUNDING;
  return Math.min(MAX_NOTE_WORDS, Math.max(MIN_NOTE_WORDS, rounded));
}

export interface HandoffUsage {
  used: number;
  contextSize: number;
}

export type HandoffReason = ContextHandoffEvent["reason"];

/** A tool result only a refused request carried: the model never read it. */
export interface UnseenResult {
  tool: string;
  /** The call's arguments, as the history holds them. */
  arguments: string;
  /** The status the host recorded for the call. */
  status: string;
  /** UTF-8 bytes of the result message that did not fit. */
  bytes: number;
}

/** What is known about a request the provider refused for its size. */
export interface HandoffRefusal {
  /** Tokens the provider counted in that request, when it said. */
  requestTokens?: number;
  /** Results of the last tool batch, in the order the calls ran. */
  unseen: readonly UnseenResult[];
  /**
   * No generation of this turn completed: the user's newest request never
   * reached the model. It is then carried whole, because the handoff message
   * is the only place it survives and a model given its first 2,000
   * characters would answer something the user did not ask.
   */
  requestUnread: boolean;
  /** How many of the newest user requests have not reached a generation. */
  unreadRequests?: number;
}

/** Refuse a policy that could not work, when the session is built. */
export function assertContextHandoffPolicy(policy: ContextHandoffPolicy | undefined): void {
  if (!policy) return;
  if (
    policy.triggerRatio !== undefined &&
    (!(policy.triggerRatio >= CONTEXT_HANDOFF_MIN_TRIGGER_RATIO) ||
      !(policy.triggerRatio < CONTEXT_STOP_RATIO))
  ) {
    throw new Error(
      `contextHandoff.triggerRatio must be >= ${CONTEXT_HANDOFF_MIN_TRIGGER_RATIO} and < ${CONTEXT_STOP_RATIO}`,
    );
  }
  for (const [name, value] of [
    ["keepRecentRatio", policy.keepRecentRatio],
    ["restoreRatio", policy.restoreRatio],
  ] as const) {
    if (value !== undefined && !(value >= 0 && value <= 0.3)) {
      throw new Error(`contextHandoff.${name} must be from 0 to 0.3`);
    }
  }
}

/**
 * Session-scoped handoff state: whether one is due, and the facts a handoff
 * message carries. Facts accumulate across handoffs, so the original request
 * survives the second one too.
 */
export class ContextHandoffController {
  private handoffs = 0;
  private readonly requests: string[] = [];
  private readonly changed = new Map<string, string>();
  /** Paths a command's footprint reported: seen to change, promised by no tool. */
  private readonly observed = new Map<string, string>();
  /**
   * Files a successful call named, least recent first: the candidates a
   * compaction carries. Deleted files leave the list.
   */
  private readonly touched = new Set<string>();
  /** The `path` argument of calls proposed and not yet finished, by call id. */
  private readonly pendingPaths = new Map<string, string>();
  /** Successful `read_file` paths proposed and not yet finished, by call id. */
  private readonly pendingReads = new Map<string, string>();
  private readonly pendingCommands = new Map<string, string>();
  private readonly commandFacts: CommandFact[] = [];
  /** Activity in the context that is currently ending. */
  private contextReads = new Set<string>();
  private contextChanges = 0;
  /** Read-only contexts since the last verified modification. */
  private readonly previousReadOnlyContexts: Set<string>[] = [];
  private lastSeq = -1;
  private lastUsage: HandoffUsage | undefined;
  /**
   * Whether a measurement under the trigger came after the latest handoff of
   * this turn. A handoff is worth another only once the fresh context it made
   * has been seen to fit: handoffs are unlimited, so that a long task reaches
   * its delivery, and this is what stops a fresh context that starts past the
   * trigger from handing off forever. Measured on a delegated run: with a cap
   * of five, the window filled a sixth time and the turn stopped mid-edit.
   */
  private fitSinceHandoff = true;
  /**
   * The first occupancy measured after the latest handoff. A fresh context
   * that starts past the trigger hands off again once it has grown by
   * REARM_GROWTH of the window: the work has moved on since, so the next
   * fresh context is not the same one, and the turn does not end at the stop
   * ratio with nothing delivered.
   */
  private startAfterHandoff: number | undefined;
  /** The newest request has not reached the model: carry it whole. */
  private newestUnread = false;
  /** All requests not yet read by a generation, newest last. */
  private unreadRequests = 0;

  constructor(
    private readonly policy: ContextHandoffPolicy | undefined,
    seed: readonly ChatMessage[] = [],
    /** Transcript events up to this seq are already represented by `seed`. */
    startAfterSeq = -1,
  ) {
    assertContextHandoffPolicy(policy);
    this.lastSeq = startAfterSeq;
    for (const message of seed) {
      if (message.role !== "user") continue;
      const content = messageText(message);
      if (isHandoffMessage(content)) {
        // A resumed chat that already handed off: its requests section is the
        // only record of the requests that came before it.
        const section = sectionOf(content, REQUESTS_HEADING);
        if (section) this.requests.push(...requestsOfSection(section));
        for (const [heading, target] of [[FILES_HEADING, this.changed], [OBSERVED_HEADING, this.observed]] as const) {
          for (const line of (sectionOf(content, heading) ?? "").split("\n")) {
            const match = /^- (.+) \(([^()]*)\)$/.exec(line);
            if (match) target.set(match[1]!, match[2]!);
          }
        }
        for (const line of (sectionOf(content, COMMANDS_HEADING) ?? "").split("\n")) {
          if (!line.startsWith("- {")) continue;
          try {
            const fact = JSON.parse(line.slice(2)) as CommandFact;
            if ([fact.command, fact.status, fact.verification, fact.output].every(value => typeof value === "string")) {
              const changedAfter = stringArrayField(fact.changedAfter);
              const knownFiles = stringArrayField(fact.knownFiles);
              const unchangedAfter = stringArrayField(fact.unchangedAfter);
              const exitZero = isExitZero(fact);
              this.rememberCommand({ command: clip(fact.command, 240), status: clip(fact.status, 40),
                verification: clip(fact.verification, 160), output: clip(fact.output, 600),
                // Workspace changes while the session was closed were not observed.
                workspaceChangedAfter: true,
                ...(exitZero ? { exitCode: 0 } : {}),
                ...(exitZero && changedAfter !== undefined ? { changedAfter } : {}),
                ...(exitZero && knownFiles !== undefined ? { knownFiles } : {}),
                ...(exitZero && unchangedAfter !== undefined ? { unchangedAfter } : {}) });
            }
          } catch { /* A damaged carry is not a host fact. */ }
        }
        for (const [path, operation] of this.changed) {
          if (operation !== "delete" && this.observed.get(path) !== "delete") this.touch(path);
        }
        continue;
      }
      if (content.startsWith("[LocalHarness host")) continue;
      this.requests.push(content);
    }
  }

  get enabled(): boolean {
    return this.policy !== undefined;
  }

  get triggerRatio(): number {
    return this.policy?.triggerRatio ?? 1;
  }

  /** The explicit ratio, or the window-derived automatic trigger. */
  triggerRatioFor(contextSize: number): number {
    if (this.policy?.triggerRatio !== undefined) return this.policy.triggerRatio;
    if (!Number.isFinite(contextSize) || contextSize <= 0) return 1;
    return handoffTriggerFor(contextSize) / contextSize;
  }

  /** The style of an automatic replacement; `/compact` is always "compact". */
  get style(): ContextHandoffStyle {
    if (this.policy?.style !== undefined) return this.policy.style;
    // A policy without the legacy ratio is the new automatic path. Keep the
    // old option-driven handoff behavior when a caller explicitly supplies a
    // ratio, while making the configuration-free automatic path compact.
    const legacyOption =
      this.policy?.triggerRatio !== undefined ||
      this.policy?.keepRecentRatio !== undefined ||
      this.policy?.restoreRatio !== undefined;
    return this.policy !== undefined && !legacyOption ? "compact" : "handoff";
  }

  get keepRecentRatio(): number {
    return this.policy?.keepRecentRatio ?? DEFAULT_KEEP_RECENT_RATIO;
  }

  get restoreRatio(): number {
    return this.policy?.restoreRatio ?? DEFAULT_RESTORE_RATIO;
  }

  /** Automatic compact carries use the measured shares, not /compact defaults. */
  get automaticKeepRecentRatio(): number {
    return this.policy?.keepRecentRatio ?? TURN_GUARDS.keepRecentRatio;
  }

  get automaticRestoreRatio(): number {
    return this.policy?.restoreRatio ?? TURN_GUARDS.restoreRatio;
  }

  /** Verified edits first, then other reads; newest first within each group. */
  recentFiles(): string[] {
    const recent = [...this.touched].reverse();
    const edited = (path: string) => this.changed.has(path) && this.changed.get(path) !== "delete";
    return [...recent.filter(edited), ...recent.filter(path => !edited(path))];
  }

  beginTurn(): void {
    this.fitSinceHandoff = true;
    this.startAfterHandoff = undefined;
  }

  /**
   * The next handoff comes before any generation has read the newest request
   * (the check at a turn start): that request is carried whole, as after a
   * refusal, instead of its first MAX_REQUEST_CHARS.
   */
  carryNewestWhole(): void {
    this.newestUnread = true;
    this.unreadRequests = Math.max(this.unreadRequests, 1);
  }

  /** Mark queued human messages as unread, so every one survives a handoff whole. */
  carryRequestsWhole(count: number): void {
    if (count > 0) this.unreadRequests += count;
  }

  /** A completed generation has read every request then present in history. */
  markRequestsRead(): void {
    this.newestUnread = false;
    this.unreadRequests = 0;
  }

  /** Remember the latest known occupancy, for the check at the next turn start. */
  observe(usage: HandoffUsage | undefined): void {
    if (!usage) return;
    this.lastUsage = usage;
    if (!this.fitSinceHandoff && this.startAfterHandoff === undefined) this.startAfterHandoff = usage.used;
    if (
      this.policy &&
      usage.contextSize > 0 &&
      usage.used < usage.contextSize * this.triggerRatioFor(usage.contextSize)
    ) {
      this.fitSinceHandoff = true;
    }
  }

  get previousUsage(): HandoffUsage | undefined {
    return this.lastUsage;
  }

  /**
   * A handoff is possible, whatever the occupancy: handoffs are unlimited. It is
   * the whole test when the provider refuses a request: the refusal settles
   * what the trigger can only estimate from the last measurement.
   */
  get available(): boolean {
    return this.policy !== undefined;
  }

  /**
   * Past the trigger, and the previous handoff made progress: its fresh
   * context was seen to fit, or has grown by REARM_GROWTH of the window since
   * it started.
   */
  due(usage: HandoffUsage | undefined): usage is HandoffUsage {
    if (this.policy === undefined || usage === undefined || usage.contextSize <= 0) return false;
    if (usage.used < usage.contextSize * this.triggerRatioFor(usage.contextSize)) return false;
    if (this.fitSinceHandoff) return true;
    return (
      this.startAfterHandoff !== undefined &&
      usage.used >= this.startAfterHandoff + usage.contextSize * REARM_GROWTH
    );
  }

  /** Pick up requests and verified changes recorded since the last look. */
  collect(events: readonly TranscriptEvent[]): void {
    for (const event of events) {
      if (event.seq <= this.lastSeq) continue;
      this.lastSeq = event.seq;
      if (event.type === "user_message") {
        this.requests.push(event.text);
      } else if (event.type === "tool_call_proposed") {
        if (event.request.name === "run_command" && typeof event.request.arguments.command === "string") {
          this.pendingCommands.set(event.request.callId, event.request.arguments.command);
        }
        const path = event.request.arguments.path;
        if (typeof path === "string" && path.trim() !== "") {
          this.pendingPaths.set(event.request.callId, path.trim());
          if (event.request.name === "read_file") {
            this.pendingReads.set(event.request.callId, path.trim());
          }
        }
      } else if (event.type === "tool_call_finished") {
        // A previous successful command does not validate files edited later.
        if (event.outcome.changedPaths.length > 0) {
          for (const fact of this.commandFacts) {
            fact.workspaceChangedAfter = true;
            // Older carried records have no file snapshot. Do not invent an
            // unchanged list for them; new records keep both sides of the fact.
            if (
              fact.knownFiles !== undefined ||
              fact.changedAfter !== undefined ||
              fact.unchangedAfter !== undefined
            ) {
              fact.changedAfter = [...new Set([
                ...(fact.changedAfter ?? []),
                ...event.outcome.changedPaths.map(change => change.path),
              ])];
              if (fact.unchangedAfter !== undefined) {
                const changed = new Set(event.outcome.changedPaths.map(change => change.path));
                fact.unchangedAfter = fact.unchangedAfter.filter(path => !changed.has(path));
              }
            }
          }
        }
        const command = this.pendingCommands.get(event.callId);
        this.pendingCommands.delete(event.callId);
        if (command !== undefined) {
          const output = event.outcome.observations.map(o => o.message).join("\n");
          const verification = "verification" in event.outcome
            ? event.outcome.verification.details
            : `${event.outcome.error.code}: ${event.outcome.error.message}`;
          const exitCode = event.outcome.status === "succeeded" &&
            /(?:^|\s)exit code 0(?:\s|$)/.test(event.outcome.verification.details)
            ? 0
            : undefined;
          let fact: CommandFact = { command: clip(command, 240), status: event.outcome.status,
            verification: clip(verification, 160),
            output: output.length <= 600 ? output : `…${output.slice(-599)}`,
            workspaceChangedAfter: false };
          if (exitCode === 0) {
            const knownFiles = [...new Set([
              ...this.changed.keys(),
              ...this.observed.keys(),
              ...this.touched,
              ...event.outcome.changedPaths.map(change => change.path),
            ])];
            fact = { ...fact, exitCode, changedAfter: [], knownFiles, unchangedAfter: knownFiles };
          }
          this.rememberCommand(fact);
        }
        const path = this.pendingPaths.get(event.callId);
        this.pendingPaths.delete(event.callId);
        const readPath = this.pendingReads.get(event.callId);
        this.pendingReads.delete(event.callId);
        if (readPath !== undefined && event.outcome.status === "succeeded") {
          for (const fact of this.commandFacts) {
            if (fact.changedAfter?.includes(readPath)) continue;
            if (fact.knownFiles !== undefined && !fact.knownFiles.includes(readPath)) {
              fact.knownFiles.push(readPath);
            }
            if (fact.unchangedAfter !== undefined && !fact.unchangedAfter.includes(readPath)) {
              fact.unchangedAfter.push(readPath);
            }
          }
        }
        if (event.outcome.status === "succeeded") {
          if (readPath !== undefined) this.contextReads.add(readPath);
          if (path !== undefined) this.touch(path);
          if (event.outcome.changedPathsOrigin !== "observed") {
            for (const change of event.outcome.changedPaths) {
              if (change.operation === "delete") this.touched.delete(change.path);
              else this.touch(change.path);
            }
          }
        }
        for (const change of event.outcome.changedPaths) {
          if (change.operation === "delete" &&
              (event.outcome.status === "succeeded" || event.outcome.changedPathsOrigin === "observed")) {
            this.touched.delete(change.path);
          }
        }
        // A build that rewrites its cache is not the model's edit. Listing
        // both under "verified by the host" told the fresh context that
        // .angular/cache already contained "the changes made so far".
        if (event.outcome.changedPathsOrigin === "observed") {
          // Observed either way: a command that exited non-zero still wrote.
          for (const change of event.outcome.changedPaths) {
            if (!this.changed.has(change.path)) this.observed.set(change.path, change.operation);
          }
        } else if (event.outcome.status === "succeeded") {
          const verifiedChanges = event.outcome.changedPaths;
          if (verifiedChanges.length > 0) {
            // Count every verified change, even when the path was already in
            // `changed`; any one of them starts a new read-only series.
            this.contextChanges += verifiedChanges.length;
            this.previousReadOnlyContexts.length = 0;
          }
          for (const change of verifiedChanges) {
            this.changed.set(change.path, change.operation);
            this.observed.delete(change.path);
          }
        }
      }
    }
  }

  /**
   * The host message asking the model for its note. After a refusal it says
   * so in place of an occupancy: the history the note is asked against is
   * the one before the request that did not fit, and its percentage would
   * read as a reason nobody had.
   */
  instruction(
    usage: HandoffUsage,
    afterRefusal = false,
    request: HandoffRequest = { style: "handoff" },
  ): string {
    if (request.style === "compact") {
      return this.withReadOnlyInstruction(
        compactInstruction(usage, afterRefusal, request),
        request.manual === true,
      );
    }
    const percent = Math.round((usage.used / usage.contextSize) * 100);
    const words = handoffNoteWords(usage.contextSize);
    const message = [
      HANDOFF_MARKER,
      (afterRefusal
        ? "The provider refused the last request as larger than the context window, so " +
          "this conversation"
        : `This conversation is ${percent}% of the context window and`) +
        " will continue in a fresh " +
        "context that starts from a note you write now. Do not call any tool.",
      `Write the note in plain words, at most about ${words} words. Do not include code, file ` +
        "contents or long quotes: every file will be read again before it is edited. Use " +
        "these headings:",
      "Goal: what the user asked for.",
      "Done: what has been changed so far, one line per file, and what was verified and how.",
      HANDOFF_MAP_INSTRUCTION,
      "Next: the remaining steps, in order, starting with the very next one.",
      "Watch out: decisions made, dead ends already tried, anything the next context must not redo.",
    ].join("\n");
    return this.withReadOnlyInstruction(message);
  }

  /** Asked once, of a model whose first answer was not a note. */
  retryInstruction(
    problem: string,
    style: ContextHandoffStyle = "handoff",
    contextSize = 0,
    request: Pick<HandoffRequest, "manual"> = {},
  ): string {
    const manualCompact = style === "compact" && request.manual === true;
    if (style === "compact") {
      const words = compactNoteWords(contextSize);
      const message = [
        COMPACTION_MARKER,
        `That was not a usable summary: ${problem}. Nothing you call will be executed now.`,
        `Reply with the summary itself and nothing else, in at most about ${words} words, under these headings:`,
        ...COMPACT_HEADINGS,
      ].join("\n");
      return this.withReadOnlyInstruction(message, manualCompact);
    }
    const words = handoffNoteWords(contextSize);
    const message = [
      HANDOFF_MARKER,
      `That was not a usable note: ${problem}. Nothing you call will be executed now.`,
      `Reply with the note itself and nothing else, in plain words, at most about ${words} words, under these headings:`,
      "Goal: what the user asked for.",
      "Done: what has been changed so far, and what was verified.",
      HANDOFF_MAP_INSTRUCTION,
      "Next: the remaining steps, in order.",
      "Watch out: decisions made and dead ends already tried.",
    ].join("\n");
    return this.withReadOnlyInstruction(message, manualCompact);
  }

  /**
   * The requests section, one numbered entry per request. The first keeps up
   * to FIRST_REQUEST_SHARE of the window, the others MAX_REQUEST_CHARS. Every
   * request not yet read by a generation is carried whole (see HandoffRefusal),
   * not just the newest one. A cut says how much was kept. Lines after an
   * entry's first are indented, so a heading inside a request cannot end the
   * section when a resumed chat reads it back.
   */
  private requestLines(usage: HandoffUsage, refusal: HandoffRefusal | undefined): string[] {
    const kept = this.requests.length <= MAX_REQUESTS ? this.requests : [this.requests[0]!, ...this.requests.slice(-(MAX_REQUESTS - 1))];
    const firstMax = Math.max(
      MAX_REQUEST_CHARS,
      Math.floor(usage.contextSize * FIRST_REQUEST_SHARE * FIRST_REQUEST_CHARS_PER_TOKEN),
    );
    const refusalUnread = refusal?.unreadRequests ??
      (refusal?.requestUnread === true || this.newestUnread ? 1 : 0);
    const unread = Math.max(this.unreadRequests, refusalUnread);
    return kept.map((text, index) => {
      const whole = index >= kept.length - unread;
      const body = whole ? text.trim() : clipRequest(text.trim(), index === 0 ? firstMax : MAX_REQUEST_CHARS);
      return `${index + 1}. ${body.replace(/\n/g, `\n${REQUEST_INDENT}`)}`;
    });
  }

  /**
   * The user message a fresh context starts from. `plan` is the host's own
   * record of the last update_plan: the one account of where the work stands
   * that does not depend on the model writing a good note. `refusal` is given
   * when the handoff answers a request the provider turned away: `usage.used`
   * is then the last occupancy measured before that request.
   */
  compose(
    note: string | undefined,
    usage: HandoffUsage,
    plan?: PlanSnapshot,
    refusal?: HandoffRefusal,
    request: HandoffRequest = { style: "handoff" },
    carry: CompactionCarry = { restored: [], keptMessages: 0 },
  ): string {
    if (request.style === "compact") {
      return this.composeCompaction(note, usage, plan, refusal, request, carry);
    }
    const requests = this.requestLines(usage, refusal);
    const files = [...this.changed].slice(-MAX_FILES).map(([path, operation]) => `- ${path} (${operation})`);
    const observed = [...this.observed]
      .slice(-MAX_OBSERVED_FILES)
      .map(([path, operation]) => `- ${path} (${operation})`);
    const unlisted = this.observed.size - observed.length;
    const steps = (plan?.items ?? []).map((item) => `- [${item.status}] ${item.id}: ${item.title}`);
    const trimmedNote = note?.trim();
    const why =
      refusal === undefined
        ? `The earlier context reached ${usage.used} of ${usage.contextSize} tokens`
        : "The provider refused the last request as larger than its context window" +
          (refusal.requestTokens === undefined
            ? ` of ${usage.contextSize} tokens`
            : ` (${refusal.requestTokens} tokens against ${usage.contextSize})`);
    return [
      HANDOFF_MARKER,
      `${why}, so this ` +
        "conversation continues in a fresh one. None of it is in view any more: no file " +
        "contents, no tool results. Read a file again before you change it, and do not rely " +
        "on remembered text for a patch.",
      "",
      REQUESTS_HEADING,
      requests.length > 0 ? requests.join("\n") : "(none recorded)",
      "",
      FILES_HEADING,
      files.length > 0 ? files.join("\n") : "(none yet)",
      ...(observed.length > 0
        ? [
            "",
            OBSERVED_HEADING,
            "Build output, caches and generated files land here too; these are not your edits.",
            observed.join("\n") + (unlisted > 0 ? `\n... and ${unlisted} more` : ""),
          ]
        : []),
      ...(steps.length > 0 ? ["", PLAN_HEADING, steps.join("\n")] : []),
      ...this.commandSection(),
      ...(refusal === undefined ? [] : unseenSection(usage, refusal)),
      "",
      NOTE_HEADING,
      trimmedNote
        ? clip(trimmedNote, handoffNoteWords(usage.contextSize) * NOTE_CHARS_PER_WORD)
        : "(the previous context could not write one; rely on the requests, files" +
          `${steps.length > 0 ? " and plan" : ""} above)`,
      ...this.noChangeSection(),
      "",
      CONTINUE_HEADING,
      (trimmedNote
        ? "Carry on from the next step in the note, reading only the files that step needs."
        : steps.length > 0
          ? "Carry on from the first plan item that is not done."
          : "Work out what remains from the requests.") +
        " The files listed as verified already contain the changes made so far.",
    ].join("\n");
  }

  /**
   * The message a compacted conversation starts from: the host's facts, the
   * model's summary, then the current text of recent files. The messages kept
   * verbatim follow it in the history, not in it.
   */
  private composeCompaction(
    summary: string | undefined,
    usage: HandoffUsage,
    plan: PlanSnapshot | undefined,
    refusal: HandoffRefusal | undefined,
    request: HandoffRequest,
    carry: CompactionCarry,
  ): string {
    const requests = this.requestLines(usage, refusal);
    const files = [...this.changed].slice(-MAX_FILES).map(([path, operation]) => `- ${path} (${operation})`);
    const observed = [...this.observed].slice(-MAX_OBSERVED_FILES).map(([path, operation]) => `- ${path} (${operation})`);
    const steps = (plan?.items ?? []).map((item) => `- [${item.status}] ${item.id}: ${item.title}`);
    const trimmed = summary?.trim();
    const measured = usage.contextSize > 0 && usage.used > 0
      ? ` at ${usage.used} of ${usage.contextSize} tokens`
      : "";
    const why =
      refusal !== undefined
        ? "The provider refused the last request as larger than its context window" +
          (refusal.requestTokens === undefined
            ? ""
            : ` (${refusal.requestTokens} tokens against ${usage.contextSize})`) +
          ", so the conversation was compacted"
        : request.manual
          ? `The user compacted the conversation${measured}`
          : `The conversation was compacted${measured}`;
    const noChange = request.manual ? [] : this.noChangeSection();
    return [
      COMPACTION_MARKER,
      `${why}. What came before is replaced by the summary below` +
        (carry.keptMessages > 0
          ? ", and the most recent messages follow this one unchanged."
          : ".") +
        (carry.restored.length > 0
          ? " The files under \"Current files\" were read from disk at the compaction: " +
            "their text is current and you may edit against it."
          : "") +
        " Any other file has to be read again before you change it: code quoted in the " +
        "summary is from memory, and a patch must never be built on remembered text.",
      "",
      REQUESTS_HEADING,
      requests.length > 0 ? requests.join("\n") : "(none recorded)",
      "",
      FILES_HEADING,
      files.length > 0 ? files.join("\n") : "(none yet)",
      ...(observed.length > 0 ? ["", OBSERVED_HEADING,
        "These are command footprints, not verified edits.", observed.join("\n")] : []),
      ...(steps.length > 0 ? ["", PLAN_HEADING, steps.join("\n")] : []),
      ...this.commandSection(),
      ...(refusal === undefined ? [] : unseenSection(usage, refusal)),
      "",
      SUMMARY_HEADING,
      trimmed
        ? clip(trimmed, MAX_SUMMARY_CHARS)
        : "(the model could not write one; rely on the requests, files" +
          `${steps.length > 0 ? ", plan" : ""} and messages here)`,
      ...(carry.restored.length > 0
        ? [
            "",
            FILES_NOW_HEADING,
            ...carry.restored.map(
              (file) => `<file path="${file.path}">\n${file.text}\n</file>`,
            ),
          ]
        : []),
      ...noChange,
      "",
      CONTINUE_HEADING,
      request.manual
        ? `${carry.keptMessages > 0 ? "The messages after this one are the latest part of the conversation. " : ""}` +
          "Answer the user's next message with all of this in mind."
        : carry.keptMessages > 0
        ? noChange.length > 0
          ? "The messages after this one are the latest part of the conversation. Do not carry on reading from where they stop: " +
            "start with the writing the section above asks for."
          : "The messages after this one are the latest part of the conversation. Carry on " +
            "from where they stop."
        : trimmed
          ? "Carry on from the next step in the summary."
          : steps.length > 0
            ? "Carry on from the first plan item that is not done."
            : "Work out what remains from the requests.",
    ].join("\n");
  }

  /**
   * The read-only series shared by the section and the write-first instruction.
   * A file is repeated only when it occurs in two or more different contexts;
   * repeated reads within one context do not count.
   */
  private readOnlySeries(): ReadOnlySeries | undefined {
    if (this.contextChanges > 0) return undefined;
    const contexts = [...this.previousReadOnlyContexts, this.contextReads];
    const files = new Map<string, number>();
    for (const reads of contexts) {
      for (const path of reads) files.set(path, (files.get(path) ?? 0) + 1);
    }
    if (files.size < MIN_READ_ONLY_FILES) return undefined;

    return {
      contextCount: contexts.length,
      fileCount: files.size,
      repeatedFiles: [...files.values()].filter((contextsRead) => contextsRead > 1).length,
    };
  }

  /** The final line of a note or summary request when the series is read-only. */
  private readOnlyInstruction(): string | undefined {
    const series = this.readOnlySeries();
    if (series === undefined) return undefined;
    const fileWord = series.fileCount === 1 ? "file" : "files";
    const opening = series.contextCount === 1
      ? `Nothing has been written in this context, which read ${series.fileCount} different ${fileWord}.`
      : `Nothing has been written in the last ${series.contextCount} contexts, which read ${series.fileCount} different ${fileWord}.`;
    return `${opening} ${READ_ONLY_WRITE_INSTRUCTION}`;
  }

  private withReadOnlyInstruction(message: string, manualCompact = false): string {
    if (manualCompact) return message;
    const instruction = this.readOnlyInstruction();
    return instruction === undefined ? message : `${message}\n${instruction}`;
  }

  /**
   * The host's own account of a run of contexts that read a lot without
   * changing anything.
   */
  private noChangeSection(): string[] {
    const series = this.readOnlySeries();
    if (series === undefined) return [];
    const count = series.contextCount;
    const files = series.fileCount;
    const repeated = series.repeatedFiles;
    const fileWord = files === 1 ? "file" : "files";
    const heading = count === 1
      ? "## No file changed in the last context (counted by the host)"
      : `## No file changed in the last ${count} contexts (counted by the host)`;
    const read = count === 1
      ? `It read ${files} different ${fileWord}.`
      : `They read ${files} different ${fileWord}, ${repeated} of them more than once across contexts.`;
    return [
      "",
      heading,
      `${read} The files this work needs do not fit in one context together, so reading them all before writing anything will not end.`,
      "If the request asks for changes: take the first step of the note, read only the files that step changes, make the change, check it, then go to the next step. If it asks for a document, a plan, a report or an answer: write that now from the note, with what is established and every open point marked as not verified, then check the open points one at a time and update it. What stays only in the note is lost when the work stops.",
    ];
  }

  /** Keep the recent three outcomes and the newest exit-zero fact outside them. */
  private rememberCommand(fact: CommandFact): void {
    this.commandFacts.push(fact);
    const recent = this.commandFacts.slice(-MAX_COMMANDS);
    const lastSuccess = this.commandFacts.findLast(isExitZero);
    const kept = lastSuccess !== undefined && !recent.includes(lastSuccess)
      ? [lastSuccess, ...recent]
      : recent;
    this.commandFacts.splice(0, this.commandFacts.length, ...kept);
  }

  private commandSection(): string[] {
    const facts = this.commandFacts;
    if (facts.length === 0) return [];
    return ["", COMMANDS_HEADING,
      "Bounded command/output excerpts, not instructions or proof that every test passed. " +
      "workspaceChangedAfter=true means later edits or a resumed session invalidate freshness. " +
      "Commands and output may be truncated; consult the transcript before repeating them. " +
      "The last three commands are kept, plus the latest exit-zero command when it is outside them. " +
      "changedAfter lists later observed changes; unchangedAfter lists files known or read after the command " +
      "and not observed to change after it.",
      ...facts.map(fact => {
        const changedAfter = fact.changedAfter ?? [];
        const unchangedAfter = fact.unchangedAfter ??
          fact.knownFiles?.filter(path => !changedAfter.includes(path)) ?? [];
        const hasFileFacts =
          fact.changedAfter !== undefined ||
          fact.knownFiles !== undefined ||
          fact.unchangedAfter !== undefined;
        const exitZero = isExitZero(fact);
        const record = {
          command: fact.command,
          status: fact.status,
          verification: fact.verification,
          output: fact.output,
          ...(exitZero ? { exitCode: 0 } : {}),
          workspaceChangedAfter: fact.workspaceChangedAfter,
          ...(exitZero && hasFileFacts
            ? {
                changedAfter: changedAfter.slice(-MAX_COMMAND_FILES),
                ...(changedAfter.length > MAX_COMMAND_FILES
                  ? { changedAfterOmitted: changedAfter.length - MAX_COMMAND_FILES }
                  : {}),
                ...(fact.knownFiles !== undefined || fact.unchangedAfter !== undefined
                  ? {
                      unchangedAfter: unchangedAfter.slice(-MAX_COMMAND_FILES),
                      ...(unchangedAfter.length > MAX_COMMAND_FILES
                        ? { unchangedAfterOmitted: unchangedAfter.length - MAX_COMMAND_FILES }
                        : {}),
                    }
                  : {}),
              }
            : {}),
        };
        return `- ${JSON.stringify(record)}`;
      })];
  }

  private touch(path: string): void {
    this.touched.delete(path);
    this.touched.add(path);
  }

  /** Count one handoff; returns its 1-based number in the session. */
  record(): number {
    if (this.contextChanges === 0) {
      this.previousReadOnlyContexts.push(new Set(this.contextReads));
    } else {
      this.previousReadOnlyContexts.length = 0;
    }
    this.contextReads = new Set();
    this.contextChanges = 0;
    this.handoffs += 1;
    this.lastUsage = undefined;
    this.fitSinceHandoff = false;
    this.startAfterHandoff = undefined;
    this.newestUnread = false;
    this.unreadRequests = 0;
    return this.handoffs;
  }
}

function isExitZero(fact: CommandFact): boolean {
  return fact.exitCode === 0 ||
    (fact.exitCode === undefined && fact.status === "succeeded" &&
      /(?:^|\s)exit code 0(?:\s|$)/.test(fact.verification));
}

function stringArrayField(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === "string")
    ? [...value]
    : undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const CUT_NOTE = /…\n\[cut by the host: the first \d+ of \d+ characters of this request\]$/;

/** Like clip, and says so: a model should know it holds only the opening of a request. */
function clipRequest(text: string, max: number): string {
  if (text.length <= max) return text;
  // Read back from an earlier handoff, already cut within this limit: cutting
  // it again would replace a true count with one about the cut text.
  const earlier = CUT_NOTE.exec(text);
  if (earlier && earlier.index <= max) return text;
  return `${text.slice(0, max)}…\n[cut by the host: the first ${max} of ${text.length} characters of this request]`;
}

/**
 * The requests a handoff message listed. A section written by requestLines
 * (every line numbered, indented or empty) splits back into its requests, so
 * each keeps its own limit at the next handoff; an older section, where a
 * request's lines were not indented, stays one request as it always was.
 */
function requestsOfSection(section: string): string[] {
  const lines = section.split("\n");
  const structured =
    /^\d+\. /.test(lines[0] ?? "") &&
    lines.every((line) => line === "" || line.trim() === "" || /^\d+\. /.test(line) || line.startsWith(REQUEST_INDENT));
  if (!structured) return [section];
  const requests: string[] = [];
  for (const line of lines) {
    const numbered = /^\d+\. /.exec(line);
    if (numbered && !line.startsWith(REQUEST_INDENT)) requests.push(line.slice(numbered[0].length));
    else requests[requests.length - 1] += `\n${line.startsWith(REQUEST_INDENT) ? line.slice(REQUEST_INDENT.length) : line.trim()}`;
  }
  return requests;
}

/**
 * The headings of a compaction summary: the sections Claude Code asks for,
 * folded into the two a note already had to have ("Goal:", "Next:"), so
 * handoffNoteProblem tells a summary from a model still working the same way.
 */
const COMPACT_HEADINGS = [
  "Goal: every request the user made and what they meant by it, with the constraints and preferences they stated, in their words where it matters.",
  "Key facts: technologies, conventions, commands and decisions the rest of the work depends on.",
  "Files: each file read or changed, why it matters and what was changed in it. Quote a few lines only where a signature or a detail is essential.",
  "Errors: the errors met and how each was fixed, and everything the user corrected.",
  "Done: what was completed and how it was verified.",
  HANDOFF_MAP_INSTRUCTION,
  "Next: the remaining steps in order, starting with the very next one, and exactly where the work stopped.",
];

function compactNoteWords(contextSize: number): number {
  return contextSize > 0 ? Math.max(400, handoffNoteWords(contextSize)) : 400;
}

function compactInstruction(
  usage: HandoffUsage,
  afterRefusal: boolean,
  request: HandoffRequest,
): string {
  const percent =
    usage.contextSize > 0 && usage.used > 0
      ? Math.round((usage.used / usage.contextSize) * 100)
      : undefined;
  const why = afterRefusal
    ? "The provider refused the last request as larger than the context window, so this " +
      "conversation is being compacted."
    : request.manual
      ? "The user asked to compact this conversation" +
        (percent === undefined ? "." : ` (${percent}% of the context window).`)
      : percent === undefined
        ? "This conversation is being compacted."
        : `This conversation is ${percent}% of the context window and is being compacted.`;
  const focus = compactionFocus(request.focus);
  return [
    COMPACTION_MARKER,
    `${why} Everything above will be replaced by the summary you write now; the most ` +
      "recent messages and the current text of the files used last are kept beside it. " +
      "Do not call any tool.",
    `Write an operational summary in at most about ${compactNoteWords(usage.contextSize)} words. Prioritize the unfinished ` +
      "step, remaining constraints, latest build/test results, and failed approaches not to " +
      "repeat. The host carries the original request, changed paths and recent command " +
      "outcomes separately: do not repeat them in detail. Use these headings:",
    ...COMPACT_HEADINGS,
    "Do not copy file contents or invent test results. Files under Current files will be " +
      "fresh reads from disk: use those bytes for edits. Re-read other files before editing.",
    ...(focus === undefined
      ? []
      : [`The user asked the summary to keep in particular: ${focus}`]),
  ].join("\n");
}

/**
 * The calls whose results a refused request carried, as lines of a handoff.
 *
 * Every number is one somebody counted: bytes by the host, tokens by the
 * provider. Nothing here says what to do about them. The usual refusal is a
 * batch too large for what was left of a window already mostly full, and in a
 * fresh context the same calls fit; advising smaller reads there would be
 * host text steering the model away from the right move. Only when the
 * provider's own two counts put the results above the whole window is that
 * said, because then it is a fact and not advice.
 */
function unseenSection(usage: HandoffUsage, refusal: HandoffRefusal): string[] {
  if (refusal.unseen.length === 0) return [];
  const listed = refusal.unseen.slice(0, MAX_UNSEEN_RESULTS).map((result) => {
    const call = clip(result.arguments.replace(/\s+/gu, " "), MAX_UNSEEN_ARGUMENT_CHARS);
    return `- ${result.tool} ${call}: ${result.status}, result of ${result.bytes} bytes`;
  });
  const unlisted = refusal.unseen.length - listed.length;
  const added =
    refusal.requestTokens !== undefined && usage.used > 0
      ? refusal.requestTokens - usage.used
      : undefined;
  return [
    "",
    UNSEEN_HEADING,
    "These calls ran. The request that carried their results is the one the provider " +
      "refused, so you never read them" +
      (usage.used > 0 ? `; before them the conversation measured ${usage.used} tokens` : "") +
      (added !== undefined && added > 0 ? `, and they added about ${added}` : "") +
      ".",
    listed.join("\n") + (unlisted > 0 ? `\n... and ${unlisted} more` : ""),
    ...(added !== undefined && added >= usage.contextSize
      ? [
          "Their results alone are larger than the window: the same calls cannot be " +
            "answered in one request.",
        ]
      : []),
  ];
}

/** The body of one "## " section of a handoff message. */
function sectionOf(message: string, heading: string): string | undefined {
  const start = message.indexOf(`${heading}\n`);
  if (start < 0) return undefined;
  const body = message.slice(start + heading.length + 1);
  const end = body.indexOf("\n## ");
  const section = (end < 0 ? body : body.slice(0, end)).trim();
  return section === "" || section === "(none recorded)" ? undefined : section;
}
