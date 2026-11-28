/**
 * The live generation telemetry row. This module owns the whole ephemeral
 * metric state — the clock, the prefill progress and the timer that animates
 * them — so the rest of the renderer only starts, updates and seals it.
 *
 * The context meter is deliberately based on PROMPT tokens against n_ctx:
 * that is what the next request has to fit into. Adding generated output would
 * overstate occupancy and is asserted against by scripts/check-webview.cjs.
 */

import { fmt, followTail, log, pill } from "./dom.js";

/** 29783 -> 29.8K, 196608 -> 197K: the exact value stays in the tooltip. */
function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100000) return `${(n / 1000).toFixed(1)}K`;
  return `${Math.round(n / 1000)}K`;
}

/** Host and transcript payloads are validated host-side; render loosely. */
type AnyRecord = Record<string, any>;

let liveMetricsRow: HTMLElement | null = null;
let liveMetrics: AnyRecord = {};
let promptProgress: AnyRecord | null = null;
let generationStartedAt = 0;
let liveTimer: ReturnType<typeof setInterval> | null = null;

export function stopLiveTimer(): void {
  if (liveTimer !== null) clearInterval(liveTimer);
  liveTimer = null;
}

/** Start exactly one generation clock and one timer-backed metrics row. */
export function beginLiveMetrics(contextSize: number | undefined): void {
  stopLiveTimer();
  liveMetrics = { contextSize };
  promptProgress = null;
  generationStartedAt = Date.now();
  liveMetricsRow = document.createElement("div");
  liveMetricsRow.className = "pills live";
  log.appendChild(liveMetricsRow);
  metricPills(liveMetricsRow, liveMetrics, true);
  liveTimer = setInterval(() => {
    if (liveMetricsRow) metricPills(liveMetricsRow, liveMetrics, true);
  }, 200);
}

/** Seal live telemetry with the authoritative final generation metrics. */
export function finishLiveMetrics(metrics: AnyRecord): void {
  stopLiveTimer();
  const row = liveMetricsRow || document.createElement("div");
  if (!liveMetricsRow) log.appendChild(row);
  row.className = "pills";
  metricPills(row, metrics, false);
  clearLiveState();
}

/** Convert an interrupted live row into an explicit stopped state. */
export function abandonLiveMetrics(): void {
  stopLiveTimer();
  if (liveMetricsRow) {
    liveMetricsRow.className = "pills";
    liveMetricsRow.replaceChildren(pill("Stopped", "err"));
  }
  clearLiveState();
}

/** Forget every live value without touching the row (the log is being wiped). */
export function resetLiveMetrics(): void {
  stopLiveTimer();
  clearLiveState();
}

/** Ephemeral prefill progress; the final metrics remain authoritative. */
export function setPromptProgress(progress: AnyRecord): void {
  promptProgress = progress;
  refreshLiveRow();
}

export function setLiveMetrics(metrics: AnyRecord): void {
  liveMetrics = metrics;
  refreshLiveRow();
}

function clearLiveState(): void {
  liveMetricsRow = null;
  liveMetrics = {};
  promptProgress = null;
  generationStartedAt = 0;
}

function refreshLiveRow(): void {
  if (liveMetricsRow) metricPills(liveMetricsRow, liveMetrics, true);
}

/**
 * Rebuild a metrics row from one coherent snapshot. Ephemeral progress may
 * animate the live row, but the final server-derived event replaces it.
 */
function metricPills(row: HTMLElement, m: AnyRecord, live: boolean): void {
  row.replaceChildren();
  // One quiet line under the step instead of a row of badges: the live part
  // (spinner and clock) leads, the server-derived numbers follow.
  if (live) {
    if (promptProgress && !m.completionTokens) {
      const pct = promptProgress.total > 0
        ? Math.round((promptProgress.processed / promptProgress.total) * 100)
        : 0;
      row.appendChild(pill(`Reading prompt ${pct}%`, "active"));
    } else {
      row.appendChild(pill("Generating", "active"));
    }
  }
  const elapsed = live && generationStartedAt
    ? Date.now() - generationStartedAt
    : m.elapsedMs;
  if (elapsed !== undefined)
    row.appendChild(pill(`${(elapsed / 1000).toFixed(1)}s`));
  if (m.tokensPerSecond !== undefined)
    row.appendChild(pill(`${m.tokensPerSecond.toFixed(1)} t/s`, "strong"));
  if (m.completionTokens !== undefined)
    row.appendChild(pill(`${compact(m.completionTokens)} tokens`));
  if (m.promptTokens !== undefined) {
    const pct = m.contextSize ? Math.round((m.promptTokens / m.contextSize) * 100) : undefined;
    const ctx = m.contextSize
      ? `${compact(m.promptTokens)} / ${compact(m.contextSize)} context (${pct}%)`
      : `${compact(m.promptTokens)} context`;
    const node = pill(ctx);
    node.title = m.contextSize
      ? `${fmt(m.promptTokens)} of ${fmt(m.contextSize)} prompt tokens`
      : `${fmt(m.promptTokens)} prompt tokens`;
    row.appendChild(node);
  } else if (promptProgress) {
    row.appendChild(pill(`prompt ${compact(promptProgress.processed)} / ${compact(promptProgress.total)}`));
  }
  if (m.promptTokensPerSecond !== undefined)
    row.appendChild(pill(`prefill ${m.promptTokensPerSecond.toFixed(0)} t/s`));
  if (m.firstTokenMs !== undefined)
    row.appendChild(pill(`first token ${(m.firstTokenMs / 1000).toFixed(1)}s`));
  followTail();
}
