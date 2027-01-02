/** Compact, TTY-aware presentation for the interactive CLI. */

import {
  parseArtifactObservation,
  type GenerationMetrics,
  type PublishedArtifact,
  type ToolOutcome,
  type TranscriptEvent,
} from "@localharness/protocol";
import { artifactNoticeLine, type MentionNote } from "@localharness/host";
import { describeArguments, humanBytes, paint } from "./format.js";

/** Minimal output sink so the renderer can be exercised without touching stdout. */
export interface OutputSink {
  write(text: string): void;
  isTTY?: boolean;
  columns?: number;
}

export interface RenderOptions {
  /** Show raw tool observations and per-generation metrics. */
  verbose?: boolean;
  /**
   * Where a published artifact opens on this machine (server URL or local
   * copy). Absent, the artifact line carries the URL only.
   */
  artifactLocation?: (artifact: PublishedArtifact) => string | undefined;
}

export interface SessionBanner {
  workspace: string;
  profile: string;
  location: string;
  model?: string;
  contextSize?: number;
  access: string;
  chats: number;
  storage: string;
  /** Whether this chat is written to disk; absent when recording was never configured. */
  recording?: string;
  connected: boolean;
  unavailableServices?: number;
  /** One-line startup notices, shown even without verbose mode. */
  notices?: readonly string[];
  /** Extra paths and configuration facts, shown only in verbose mode. */
  details?: readonly string[];
}

/** Why the host resumed the turn, in words that state the real reason. */
export function continuationLabel(reason: string): string {
  switch (reason) {
    case "malformed_tool_call":
      return "invalid tool call, retrying";
    case "degenerate_output":
      return "repetitive generation discarded, retrying";
    case "inspection_progress":
      return "verifying the changes";
    case "post_edit_review":
      return "final review of the changes";
    case "pending_tool_notice":
      return "background output never read: asked the model to check it";
    case "empty_answer":
      return "empty answer: asked the model to continue";
    case "incomplete_plan":
      return "incomplete plan with no call";
    default:
      return `turn resumed (${reason})`;
  }
}

export function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** Collapse untrusted/process text so one failure cannot take over the terminal. */
export function compactTerminalText(text: string, max = 120): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  if (/not a git repository/iu.test(oneLine)) {
    return "this folder is not a Git repository";
  }
  if (/file content still matches the observed read hash/iu.test(oneLine)) {
    return "content read and verified";
  }
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function terminalWidth(out: OutputSink): number {
  return Math.max(48, Math.min(82, (out.columns ?? 76) - 2));
}

function truncateToWidth(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width <= 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

/** A small startup card: useful session facts, never raw provider/service dumps. */
export function renderSessionBanner(
  banner: SessionBanner,
  out: OutputSink,
  options: RenderOptions = {},
): void {
  const width = terminalWidth(out);
  const inner = width - 2;
  const heading = "─ LocalHarness ";
  const top = `╭${heading}${"─".repeat(Math.max(0, inner - heading.length))}╮`;
  const bottom = `╰${"─".repeat(inner)}╯`;
  const row = (label: string, value: string): string => {
    const labelWidth = 11;
    const available = inner - 1 - labelWidth;
    const shown = truncateToWidth(value, available);
    const padding = " ".repeat(Math.max(0, available - shown.length));
    return `│ ${paint(label.padEnd(labelWidth), "cyan", out)}${shown}${padding}│`;
  };
  const state = banner.connected ? "online" : "offline";
  const model = [banner.model, state, banner.contextSize ? `ctx ${banner.contextSize}` : undefined]
    .filter(Boolean)
    .join(" · ");

  out.write(`${paint(top, "cyan", out)}\n`);
  out.write(`${row("Workspace", banner.workspace)}\n`);
  out.write(`${row("Profile", `${banner.profile} · ${banner.location}`)}\n`);
  if (model) out.write(`${row("Model", model)}\n`);
  out.write(`${row("Access", banner.access)}\n`);
  out.write(`${row("Chats", `${banner.chats} stored · ${banner.storage}`)}\n`);
  if (banner.recording) out.write(`${row("Recording", banner.recording)}\n`);
  out.write(`${row("AI output", "AI-generated · review before use")}\n`);
  if (options.verbose) {
    for (const detail of banner.details ?? []) out.write(`${row("Detail", detail)}\n`);
  }
  out.write(`${paint(bottom, "cyan", out)}\n`);

  const unavailable = banner.unavailableServices ?? 0;
  if (!banner.connected || unavailable > 0) {
    const facts = [
      !banner.connected ? "model unreachable" : undefined,
      unavailable > 0
        ? `${unavailable} ${unavailable === 1 ? "service unavailable" : "services unavailable"}`
        : undefined,
    ].filter(Boolean);
    out.write(`${paint("!", "yellow", out)} ${facts.join(" · ")} · /diagnostics\n`);
  }
  for (const notice of banner.notices ?? []) {
    out.write(`${paint("!", "yellow", out)} ${notice}\n`);
  }
  out.write(`${paint("/help for commands · /verbose for details", "grey", out)}\n\n`);
}

/** One compact status row for events that do not belong in the transcript renderer. */
export function statusLine(
  kind: "ok" | "warning" | "info" | "error",
  message: string,
  out: OutputSink,
): string {
  const style = kind === "ok" ? "green" : kind === "error" ? "red" : kind === "warning" ? "yellow" : "cyan";
  const symbol = kind === "ok" ? "✓" : kind === "error" ? "✕" : kind === "warning" ? "!" : "·";
  return `  ${paint(symbol, style, out)} ${compactTerminalText(message)}\n`;
}

/** Render one expanded mention as a terminal context line. */
export function mentionLine(note: MentionNote, attached: boolean): string {
  const what =
    note.kind === "mcp"
      ? `MCP ${note.label}`
      : note.kind === "image"
        ? `image ${note.label}`
        : note.label;
  return attached
    ? `  + Context  ${what}\n`
    : `  ! Skipped  ${what}${note.reason ? ` · ${compactTerminalText(note.reason, 80)}` : ""}\n`;
}

export function renderEvent(
  event: TranscriptEvent,
  out: OutputSink,
  options: RenderOptions = {},
): void {
  switch (event.type) {
    case "tool_call_proposed": {
      const summary = describeArguments(event.request.name, event.request.arguments);
      out.write(
        `\n  ${paint("›", "cyan", out)} ${paint(event.request.name, "bold", out)}` +
          `${summary ? `  ${paint(compactTerminalText(summary), "grey", out)}` : ""}\n`,
      );
      break;
    }
    case "tool_call_policy":
      if (event.decision.ruling === "denied") {
        out.write(statusLine("warning", `denied · ${event.decision.reason}`, out));
      }
      break;
    case "tool_call_finished":
      renderToolOutcome(event.outcome, out, options);
      renderArtifactLine(event.outcome, out, options);
      break;
    case "generation_metrics":
      if (options.verbose) renderGenerationMetrics(event.metrics, out);
      break;
    case "user_message":
      if (event.duringTurn) {
        out.write(statusLine("info", `message added to turn · ${compactTerminalText(event.text, 80)}`, out));
      }
      break;
    case "turn_continuation":
      out.write(`  ${paint("↻", "yellow", out)} ${continuationLabel(event.reason)} · attempt ${event.attempt}\n`);
      break;
    case "provider_retry":
      out.write(
        `  ${paint("↻", "yellow", out)} provider failed (${event.code}${event.status ? ` ${event.status}` : ""}), ` +
          `retry ${event.attempt}/${event.maxAttempts} in ${Math.round(event.delayMs / 1000)} s\n`,
      );
      break;
    case "context_handoff":
      out.write(
        statusLine(
          "info",
          (event.reason === "provider_rejected"
            ? "provider refused the request as larger than its window" +
              (event.requestTokens === undefined
                ? ` of ${event.contextSize} tokens`
                : ` (${event.requestTokens}/${event.contextSize} tokens)`)
            : event.style === "compact"
              ? `conversation compacted${event.reason === "manual" ? " on request" : ""}` +
                (event.usedTokens > 0 ? ` at ${event.usedTokens}/${event.contextSize} tokens` : "") +
                ` · ${event.removedMessages} messages summarized` +
                (event.keptMessages?.length ? `, ${event.keptMessages.length} kept` : "") +
                (event.restoredFiles?.length ? `, ${event.restoredFiles.length} files reloaded` : "")
              : `context handed off at ${event.usedTokens}/${event.contextSize} tokens`) +
            (event.style === "compact" ? "" : " · fresh context started") +
            (event.noteSource === "host" ? " (no note from the model, host facts only)" : ""),
          out,
        ),
      );
      break;
    case "tool_calls_deduplicated":
      out.write(statusLine("info", `${event.dropped} duplicate tool calls skipped (${event.tools.join(", ")})`, out));
      break;
    case "tool_calls_truncated":
      out.write(statusLine("warning", `${event.dropped} tool calls over the ${event.limit} limit (${event.tools.join(", ")})`, out));
      break;
    case "change_diagnostics":
      if (event.status === "errors" || options.verbose) {
        out.write(statusLine(event.status === "errors" ? "warning" : "ok", event.detail, out));
      }
      break;
    case "plan_updated": {
      const done = event.items.filter((item) => item.status === "done").length;
      out.write(`  ${paint("Plan", "blue", out)}  ${event.items.length === 0 ? "cleared" : `${done}/${event.items.length}`}\n`);
      break;
    }
    case "history_entries": {
      const session = event.entries.find((entry) => entry.type === "session");
      out.write(
        statusLine(
          "info",
          `history · ${event.entries.length} ${event.entries.length === 1 ? "entry" : "entries"}` +
            ` from the ${event.source === "summary" ? "compaction summary" : event.source === "model" ? "model" : "host (model unusable)"}` +
            `${event.destination === "local" ? " · kept in this transcript" : " · for the shared history"}` +
            (session?.category ? ` · ${session.category}` : "") +
            (session ? ` · ${session.title.slice(0, 80)}` : ""),
          out,
        ),
      );
      break;
    }
    case "workspace_undo":
      out.write(
        statusLine(
          event.status === "restored"
            ? "ok"
            : event.status === "conflict" || event.status === "failed"
              ? "error"
              : "info",
          event.detail,
          out,
        ),
      );
      break;
    case "turn_stopped":
      if (event.reason !== "completed") {
        out.write(`\n${statusLine("warning", `turn stopped (${event.reason}) · ${event.detail}`, out)}`);
      }
      break;
    default:
      break;
  }
}

export function renderToolOutcome(
  outcome: ToolOutcome,
  out: OutputSink,
  options: RenderOptions = {},
): void {
  const succeeded = outcome.status === "succeeded";
  // A compact successful call is just its proposed title. Artifact lines are
  // rendered separately, and /verbose retains the complete old outcome.
  if (succeeded && !options.verbose) return;
  const rawDetail = succeeded
    ? outcome.verification.details
    : `${outcome.error.code}: ${outcome.error.message}`;
  const detail = compactTerminalText(rawDetail, options.verbose ? 400 : 120);
  const bytes = outcome.observations.reduce(
    (total, observation) => total + Buffer.byteLength(observation.message ?? "", "utf8"),
    0,
  );
  const cost = bytes > 0 ? ` ${paint(`· ${humanBytes(bytes)}`, "grey", out)}` : "";
  const symbol = succeeded ? "✓" : outcome.status === "cancelled" ? "■" : "✕";
  const colour = succeeded ? "green" : outcome.status === "cancelled" ? "yellow" : "red";
  out.write(`  ${paint(symbol, colour, out)} ${detail}${cost}\n`);

  if (!options.verbose) return;
  const output = outcome.observations
    .filter((observation) => observation.source !== "system")
    .map((observation) => observation.message)
    .join("");
  if (output) {
    const excerpt = output.length > 2_000 ? `${output.slice(0, 2_000)}…` : output;
    out.write(`${paint(excerpt.replace(/^/gmu, "    │ "), "grey", out)}\n`);
  }
}

/**
 * One line when a tool call published an artifact: title, version, kind and
 * where to open it, so the address is on screen without `--verbose`.
 */
export function renderArtifactLine(
  outcome: ToolOutcome,
  out: OutputSink,
  options: RenderOptions = {},
): void {
  if (outcome.status !== "succeeded") return;
  for (const observation of outcome.observations) {
    if (observation.source !== "system") continue;
    const artifact = parseArtifactObservation(observation.message);
    if (artifact === undefined) continue;
    const location = options.artifactLocation?.(artifact) ?? artifact.url;
    out.write(`  ${paint("◆", "cyan", out)} ${artifactNoticeLine(artifact, location)}\n`);
  }
}

export function renderGenerationMetrics(metrics: GenerationMetrics, out: OutputSink): void {
  const parts: string[] = [];
  if (metrics.promptTokens !== undefined) {
    const ctx = metrics.contextSize
      ? `/${metrics.contextSize} (${Math.round((metrics.promptTokens / metrics.contextSize) * 100)}%)`
      : "";
    parts.push(`ctx ${metrics.promptTokens}${ctx}`);
  }
  if (metrics.tokensPerSecond !== undefined) parts.push(`${metrics.tokensPerSecond.toFixed(1)} tok/s`);
  if (metrics.promptTokens !== undefined && metrics.completionTokens !== undefined) {
    parts.push(`${metrics.promptTokens}→${metrics.completionTokens} tok`);
  }
  if (metrics.elapsedMs !== undefined) parts.push(`${(metrics.elapsedMs / 1000).toFixed(1)}s`);
  if (parts.length) out.write(`  ${paint(parts.join(" · "), "grey", out)}\n`);
}

/** Final, single-line cost footer for a complete user turn. */
export function renderTurnFooter(summary: string, out: OutputSink): void {
  const width = Math.min(terminalWidth(out) - 4, 64);
  out.write(`\n${paint("─".repeat(width), "grey", out)}\n`);
  out.write(`${paint(summary.replace(/^session\b/u, "Session"), "grey", out)}\n`);
}

/** Minimal unified-diff highlighting without changing the diff bytes themselves. */
export function renderDiff(diff: string, out: OutputSink): void {
  const bounded = diff.length > 96 * 1024 ? `${diff.slice(0, 96 * 1024)}\n… diff truncated` : diff;
  out.write("\n");
  for (const line of bounded.split(/\r?\n/u)) {
    const colour = line.startsWith("+") && !line.startsWith("+++")
      ? "green"
      : line.startsWith("-") && !line.startsWith("---")
        ? "red"
        : line.startsWith("@@")
          ? "cyan"
          : line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---")
            ? "bold"
            : "grey";
    out.write(`${paint(line, colour, out)}\n`);
  }
}

/**
 * Streams provider-supplied reasoning in a visually separate terminal panel.
 * A left edge keeps it streamable token by token without buffering the model.
 */
export class ModelReasoningPanel {
  private open = false;
  private atLineStart = true;

  constructor(private readonly out: OutputSink) {}

  write(text: string): void {
    if (text.length === 0) return;
    if (!this.open) {
      this.open = true;
      this.out.write(`\n${paint("╭─ Model reasoning", "blue", this.out)}\n`);
    }

    const lines = text.replace(/\r\n?/gu, "\n").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.length > 0) {
        if (this.atLineStart) {
          this.out.write(`${paint("│", "blue", this.out)} `);
          this.atLineStart = false;
        }
        this.out.write(paint(line, "grey", this.out));
      }
      if (index < lines.length - 1) {
        this.out.write("\n");
        this.atLineStart = true;
      }
    }
  }

  close(): void {
    if (!this.open) return;
    if (!this.atLineStart) this.out.write("\n");
    this.out.write(`${paint("╰─", "blue", this.out)}\n`);
    this.open = false;
    this.atLineStart = true;
  }
}

/** Animated activity is TTY-only, so redirected output remains stable and parseable. */
export class ActivityIndicator {
  private timer: ReturnType<typeof setInterval> | undefined;
  private visible = false;
  private frame = 0;
  private label = "";

  constructor(private readonly out: OutputSink) {}

  start(label = "Waiting for model stream"): void {
    this.stop();
    if (this.out.isTTY !== true || process.env.TERM === "dumb") return;
    this.label = label;
    this.visible = true;
    this.draw();
    this.timer = setInterval(() => {
      this.frame += 1;
      this.draw();
    }, 90);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.visible) this.out.write("\r\u001b[2K");
    this.visible = false;
  }

  private draw(): void {
    const frames = ["◐", "◓", "◑", "◒"];
    const frame = frames[this.frame % frames.length]!;
    this.out.write(`\r${paint(frame, "cyan", this.out)} ${paint(this.label, "grey", this.out)}`);
  }
}
