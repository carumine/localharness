/**
 * The report of a browser session: built by the host from the journal; the
 * model adds only a title, a summary and its own verdict.
 *
 * The outcome is computed, the way the rest of the product refuses a tool's
 * own claim of success: `passed` only when no kept step failed and every check
 * of browser_wait passed. The model's verdict is shown apart, as the model's
 * opinion, and when the two differ the report says so at the top.
 *
 * Two files in the session folder: report.md (read in the editor) and
 * report.html — self-contained, light and dark theme, screenshots embedded as
 * data: JPEGs (at most 12 and 8 MB), no remote resource of any kind, so it can
 * be published as is with artifact_publish (the artifact CSP allows
 * `img-src data:`). Secret values are masked everywhere; URLs carry no query.
 */

import type { JournalStep } from "./journal.js";
import type { BrowserSession } from "./session.js";
import { redactUrl } from "./secrets.js";
import { clipList, dedupe, formatRequest } from "./session.js";

export type Verdict = "passed" | "failed" | "blocked";

export const MAX_EMBEDDED_BYTES = 8 * 1024 * 1024;

export interface ReportInput {
  title: string;
  summary: string;
  verdict: Verdict;
  /** Step numbers to keep; absent: all. */
  steps?: number[];
}

export interface ReportContent {
  outcome: "passed" | "failed";
  markdown: string;
  html: string;
  embedded: number;
  kept: JournalStep[];
  checks: Array<{ label: string; passed: boolean }>;
  /** Why the outcome is what it is, one line. */
  reason: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function escapeCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
}

/** Compute the outcome and render both files; nothing is written here. */
export function buildReport(session: BrowserSession, input: ReportInput, mask: (text: string) => string): ReportContent {
  const all = session.journal.all();
  const wanted = input.steps && input.steps.length > 0 ? new Set(input.steps) : undefined;
  const kept = wanted ? all.filter((step) => wanted.has(step.n)) : [...all];
  const failedSteps = kept.filter((step) => !step.ok);
  const checks = kept.filter((step) => step.check).map((step) => step.check as { label: string; passed: boolean });
  const failedChecks = checks.filter((check) => !check.passed);
  const outcome: "passed" | "failed" = failedSteps.length === 0 && failedChecks.length === 0 ? "passed" : "failed";
  const reason =
    outcome === "passed"
      ? checks.length === 0
        ? "no step failed, but no check was recorded: nothing was verified with browser_wait check"
        : `no step failed and all ${checks.length} checks passed`
      : `${failedSteps.length} step${failedSteps.length === 1 ? "" : "s"} failed, ${failedChecks.length} of ${checks.length} checks failed`;
  const differs = (input.verdict === "passed") !== (outcome === "passed");
  const origin = (() => {
    try {
      return new URL(session.url).origin;
    } catch {
      return undefined;
    }
  })();
  const consoleErrors = dedupe(session.consoleEntries.filter((entry) => entry.level === "error").map((entry) => entry.text));
  const badRequests = dedupe(
    session.network
      .filter((entry) => entry.failed !== undefined || (entry.status ?? 0) >= 400)
      .map((entry) => formatRequest(entry, origin).replace(/ \(\d+ ms\)$/u, "")),
  );
  const blocked = dedupe(session.blocked);
  const downloads = [...session.downloads.values()].map((entry) => `${entry.name} (${entry.bytes} bytes, ${entry.state})`);
  const screenshots = all.filter((step) => step.screenshot).map((step) => ({ step: step.n, path: step.screenshot as string }));
  const ended = new Date();
  const environment = [
    `browser: ${session.launched.product}`,
    `started: ${new Date(session.startedAt).toISOString()}, duration ${duration(ended.getTime() - session.startedAt)}`,
    `last page: ${redactUrl(session.url)}`,
    `allowed origins: ${session.guard.describe()}`,
  ];

  // ---- Markdown
  const md: string[] = [];
  md.push(`# ${input.title}`, "");
  if (differs) {
    md.push(`> **The host's outcome (${outcome}) differs from the model's verdict (${input.verdict}).**`, "");
  }
  md.push(`**Outcome (computed by the host): ${outcome.toUpperCase()}** — ${reason}.`, "");
  md.push(`Model's verdict: ${input.verdict}.`, "");
  md.push("## Summary", "", input.summary, "");
  md.push("## Steps", "", "| # | Tool | Target | Result | ms | URL |", "|---|---|---|---|---|---|");
  for (const step of kept) {
    md.push(
      `| ${step.n} | ${step.tool.replace("browser_", "")} | ${escapeCell(step.target ?? "")} | ${step.ok ? "ok" : "**FAILED**"}: ${escapeCell(step.detail)} | ${step.durationMs} | ${escapeCell(step.url ?? "")} |`,
    );
  }
  md.push("");
  md.push("## Checks", "");
  if (checks.length === 0) md.push("None recorded.");
  for (const check of checks) md.push(`- ${check.passed ? "passed" : "**FAILED**"}: ${check.label}`);
  md.push("");
  const section = (title: string, lines: string[]) => {
    md.push(`## ${title}`, "", ...(lines.length === 0 ? ["None."] : lines.map((line) => `- ${line}`)), "");
  };
  section("Console errors", consoleErrors);
  section("Failed requests (4xx, 5xx, network errors)", badRequests);
  section("Requests blocked by the origin guard", blocked);
  section("Downloads", downloads);
  section("JavaScript dialogs (accepted)", session.dialogs);
  section("Popups (closed)", session.popups);
  section("Screenshots", screenshots.map((shot) => `step ${shot.step}: ${shot.path}`));
  section("Environment", environment);
  const markdown = mask(md.join("\n"));

  // ---- HTML
  let embeddedBytes = 0;
  let embedded = 0;
  const images: string[] = [];
  for (const shot of screenshots) {
    const data = session.embeds.get(shot.path);
    if (data === undefined || embedded >= 12 || embeddedBytes + data.length > MAX_EMBEDDED_BYTES) continue;
    embeddedBytes += data.length;
    embedded += 1;
    images.push(
      `<figure><img alt="step ${shot.step}" src="data:image/jpeg;base64,${data}"><figcaption>step ${shot.step} — ${escapeHtml(mask(shot.path))}</figcaption></figure>`,
    );
  }
  const list = (lines: string[]) =>
    lines.length === 0 ? "<p class=\"muted\">None.</p>" : `<ul>${lines.map((line) => `<li>${escapeHtml(mask(line))}</li>`).join("")}</ul>`;
  const rows = kept
    .map(
      (step) =>
        `<tr class="${step.ok ? "ok" : "bad"}"><td>${step.n}</td><td>${escapeHtml(step.tool.replace("browser_", ""))}</td>` +
        `<td>${escapeHtml(mask(step.target ?? ""))}</td><td>${step.ok ? "ok" : "FAILED"}: ${escapeHtml(mask(step.detail))}</td>` +
        `<td class="num">${step.durationMs}</td><td>${escapeHtml(mask(step.url ?? ""))}</td></tr>`,
    )
    .join("");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(mask(input.title))}</title>
<style>
:root { --bg: #ffffff; --fg: #1c1f24; --muted: #5f6670; --line: #d9dde3; --ok: #1a7f37; --bad: #c62828; --card: #f6f8fa; }
@media (prefers-color-scheme: dark) { :root { --bg: #15181c; --fg: #e6e8eb; --muted: #9aa2ad; --line: #2c3239; --ok: #4ac26b; --bad: #ff6b6b; --card: #1d2126; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 1200px; padding: 16px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
h1 { font-size: 1.5rem; margin: 0 0 8px; } h2 { font-size: 1.1rem; margin: 24px 0 8px; border-bottom: 1px solid var(--line); padding-bottom: 4px; }
.outcome { font-weight: 700; font-size: 1.1rem; } .passed { color: var(--ok); } .failed { color: var(--bad); }
.warn { border-left: 4px solid var(--bad); background: var(--card); padding: 8px 12px; }
.muted { color: var(--muted); } .scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; } th, td { border-bottom: 1px solid var(--line); padding: 4px 6px; text-align: left; vertical-align: top; }
tr.bad td { color: var(--bad); } td.num { text-align: right; font-variant-numeric: tabular-nums; }
figure { margin: 12px 0; } img { max-width: 100%; height: auto; border: 1px solid var(--line); } figcaption { color: var(--muted); font-size: 0.85rem; }
pre { white-space: pre-wrap; background: var(--card); padding: 8px 12px; }
</style>
</head>
<body>
<h1>${escapeHtml(mask(input.title))}</h1>
${differs ? `<p class="warn">The host's outcome (${outcome}) differs from the model's verdict (${escapeHtml(input.verdict)}).</p>` : ""}
<p class="outcome ${outcome}">Outcome (computed by the host): ${outcome.toUpperCase()}</p>
<p class="muted">${escapeHtml(reason)}. Model's verdict: ${escapeHtml(input.verdict)}.</p>
<h2>Summary</h2>
<pre>${escapeHtml(mask(input.summary))}</pre>
<h2>Steps</h2>
<div class="scroll"><table><thead><tr><th>#</th><th>Tool</th><th>Target</th><th>Result</th><th>ms</th><th>URL</th></tr></thead><tbody>${rows}</tbody></table></div>
<h2>Checks</h2>
${list(checks.map((check) => `${check.passed ? "passed" : "FAILED"}: ${check.label}`))}
<h2>Console errors</h2>
${list(consoleErrors)}
<h2>Failed requests</h2>
${list(badRequests)}
<h2>Requests blocked by the origin guard</h2>
${list(blocked)}
<h2>Downloads</h2>
${list(downloads)}
<h2>Screenshots</h2>
${images.length === 0 ? '<p class="muted">None embedded.</p>' : images.join("\n")}
${screenshots.length > embedded ? `<p class="muted">${screenshots.length - embedded} more on disk: ${escapeHtml(clipList(screenshots.slice(embedded).map((shot) => shot.path), 6))}</p>` : ""}
<h2>Environment</h2>
${list(environment)}
</body>
</html>
`;
  return { outcome, markdown, html, embedded, kept, checks, reason };
}
