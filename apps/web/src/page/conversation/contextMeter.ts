/**
 * The ring in the top bar: how much of the model's window this chat fills,
 * and — in its title — what the session has cost so far.
 */
import { handoffTriggerFor } from "@localharness/core";
import { contextMeter, sessionUsage } from "../core/dom.js";
import { numberFormat, t } from "../core/preferences.js";

let lastContext: { used?: number; total?: number } = {};
let sessionCostText = "";

export function updateContext(used?: number, total?: number): void {
  if (typeof used === "number") lastContext.used = used;
  if (typeof total === "number" && total > 0) lastContext.total = total;
  renderContextMeter();
}

/** A redraw starts the count over: the snapshot restates what it knows. */
export function resetContext(): void {
  lastContext = {};
}

/**
 * The session's cost, kept on the meter rather than written into the
 * conversation: it restates after every turn, and a line per turn is noise in
 * a chat.
 */
export function setSessionCost(text: string): void {
  sessionCostText = text;
  sessionUsage.hidden = sessionCostText === "";
  sessionUsage.textContent = sessionCostText;
  renderContextMeter();
}

export function renderContextMeter(): void {
  const { used, total } = lastContext;
  if (typeof total !== "number") {
    contextMeter.hidden = true;
    return;
  }
  contextMeter.hidden = false;
  const ratio = typeof used === "number" ? Math.min(1, used / total) : 0;
  const percent = Math.round(ratio * 100);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  const circumference = 2 * Math.PI * 8;
  for (const kind of ["track", "fill"]) {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", "10");
    circle.setAttribute("cy", "10");
    circle.setAttribute("r", "8");
    circle.setAttribute("class", kind);
    if (kind === "fill") {
      circle.setAttribute("stroke-dasharray", String(circumference));
      circle.setAttribute("stroke-dashoffset", String(circumference * (1 - ratio)));
    }
    svg.appendChild(circle);
  }
  const label = document.createElement("span");
  label.textContent = typeof used === "number" ? `${percent}%` : `${numberFormat(Math.round(total / 1024))}k`;
  contextMeter.replaceChildren(svg, label);
  contextMeter.classList.toggle("high", ratio >= 0.7 && ratio < 0.9);
  contextMeter.classList.toggle("full", ratio >= 0.9);
  const occupancy = typeof used === "number"
    ? t("contextUsage", { used: numberFormat(used), total: numberFormat(total), pct: percent })
    : t("contextTotal", { total: numberFormat(total) });
  const detail = `${occupancy} ${t("contextHandoff", {
    trigger: numberFormat(handoffTriggerFor(total)),
  })}`;
  contextMeter.title = sessionCostText ? `${detail}\n${sessionCostText}` : detail;
  contextMeter.setAttribute("aria-label", detail);
}
