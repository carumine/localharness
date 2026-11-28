/**
 * The plan the model keeps for the task in hand: the top-bar Plan button and
 * the dropdown it opens.
 *
 * A plan is the state of the work, not a message. It is revised while the turn
 * runs and stays true long after the event that created it has scrolled away,
 * so it is drawn once — anchored under its own button, over the log — and every
 * `plan_updated` replaces what the panel shows. The button carries the count
 * (`Plan 3/7`) so the progress is readable without opening anything.
 *
 * The host replays the transcript when a chat is reopened, so the panel comes
 * back with the chat it belongs to. A replayed plan fills the panel without
 * stealing the view: only a plan that arrives while a turn is running opens the
 * dropdown by itself, and later revisions only light the button until the
 * reader looks.
 *
 * Nothing here decides what a plan means. The host owns the `update_plan` tool
 * and the transcript owns its events; this projects the newest snapshot it is
 * given, with textContent only.
 */

import { planBtn, planPanel } from "./dom.js";

type AnyRecord = Record<string, any>;

interface PlanStep {
  readonly title: string;
  readonly status: "pending" | "in_progress" | "done";
}

interface PlanView {
  readonly revision: number;
  readonly steps: PlanStep[];
  readonly explanation?: string;
}

const MARKER: Record<PlanStep["status"], string> = {
  pending: "○",
  in_progress: "●",
  done: "✓",
};

let current: PlanView | undefined;
let opened = false;
/** Whether a plan is on the top bar right now. */
let planOnBar = false;

function statusOf(raw: AnyRecord): PlanStep["status"] {
  return raw.status === "done" || raw.status === "in_progress" ? raw.status : "pending";
}

function doneCount(steps: readonly PlanStep[]): number {
  return steps.filter((step) => step.status === "done").length;
}

function headText(plan: PlanView): string {
  const done = doneCount(plan.steps);
  return `Plan · ${done}/${plan.steps.length} done · revision ${plan.revision}`;
}

function buttonTitle(plan: PlanView): string {
  return `${headText(plan)} — ${opened ? "hide" : "show"}`;
}

function stepRow(step: PlanStep): HTMLElement {
  const row = document.createElement("li");
  row.className = `planitem ${step.status}`;
  row.textContent = `${MARKER[step.status]} ${step.title}`;
  return row;
}

function renderPanel(): void {
  if (!current) return;
  const head = document.createElement("div");
  head.className = "planhead";
  head.textContent = headText(current);

  const bar = document.createElement("progress") as HTMLProgressElement;
  bar.max = current.steps.length;
  bar.value = doneCount(current.steps);
  bar.ariaLabel = `${doneCount(current.steps)} of ${current.steps.length} plan steps done`;

  const list = document.createElement("ol");
  list.className = "planitems";
  for (const step of current.steps) list.appendChild(stepRow(step));

  const blocks: HTMLElement[] = [head, bar, list];
  if (current.explanation) {
    // The host-authored reason for this revision: the one line that says why
    // the plan changed, which the transcript carries and nothing showed before.
    const why = document.createElement("div");
    why.className = "planwhy";
    why.textContent = current.explanation;
    blocks.splice(1, 0, why);
  }
  planPanel.replaceChildren(...blocks);
}

function openPanel(): void {
  if (!current) return;
  opened = true;
  planPanel.hidden = false;
  planBtn.setAttribute("aria-expanded", "true");
  planBtn.classList.remove("attention");
  planBtn.title = buttonTitle(current);
  renderPanel();
}

export function closePlanPanel(): void {
  if (!opened) return;
  opened = false;
  planPanel.hidden = true;
  planBtn.setAttribute("aria-expanded", "false");
  if (current) planBtn.title = buttonTitle(current);
}

/** The plan went away (an empty snapshot, or another revision cleared it). */
function clearPlan(): void {
  current = undefined;
  opened = false;
  planOnBar = false;
  planPanel.hidden = true;
  planPanel.replaceChildren();
  planBtn.hidden = true;
  planBtn.textContent = "Plan";
  planBtn.title = "The model's plan for this task";
  planBtn.setAttribute("aria-expanded", "false");
  planBtn.classList.remove("attention");
}

/**
 * Feed one transcript event; only `plan_updated` draws anything.
 *
 * `live` says a turn is running here, which is the only case where a new plan
 * may open the dropdown on its own: the same events arrive as a replay when a
 * chat is reopened, and a panel popping over a transcript nobody asked to see
 * would be the renderer deciding to move the reader's view.
 */
export function observePlanEvent(event: AnyRecord | undefined, live = false): void {
  if (event?.type !== "plan_updated") return;
  const rawItems = Array.isArray(event.items) ? event.items : [];
  if (rawItems.length === 0) {
    clearPlan();
    return;
  }
  const steps: PlanStep[] = rawItems.map((raw: AnyRecord) => ({
    title: typeof raw?.title === "string" && raw.title.trim() !== "" ? raw.title : "(untitled step)",
    status: statusOf(raw ?? {}),
  }));
  const explanation = typeof event.explanation === "string" ? event.explanation.trim() : "";
  current = {
    revision: Number.isSafeInteger(event.revision) && event.revision > 0 ? event.revision : 0,
    steps,
    ...(explanation === "" ? {} : { explanation }),
  };
  const done = doneCount(steps);
  // A plan the reader has never seen opens the dropdown when a turn is running;
  // every later revision only lights the button, because a reader who closed it
  // closed it on purpose and must not be dragged back by the next tick of a
  // checkbox.
  const freshPlan = !planOnBar;
  planOnBar = true;
  planBtn.hidden = false;
  planBtn.textContent = `Plan ${done}/${steps.length}`;
  planBtn.title = buttonTitle(current);
  if (opened) {
    renderPanel();
    return;
  }
  if (freshPlan && live) {
    openPanel();
    return;
  }
  planBtn.classList.add("attention");
}

/** A new or switched chat forgets the previous one's plan until its events say otherwise. */
export function resetPlanPanel(): void {
  clearPlan();
}

/** Wire the button and the two ways out of an open dropdown. Called once. */
export function wirePlanPanel(): void {
  planBtn.addEventListener("click", () => {
    if (opened) closePlanPanel();
    else openPanel();
  });
  window.addEventListener("keydown", (event) => {
    if (opened && (event as KeyboardEvent).key === "Escape") closePlanPanel();
  });
  window.addEventListener("click", (event) => {
    if (!opened) return;
    let node = (event as MouseEvent).target as HTMLElement | null | undefined;
    while (node) {
      if (node === planBtn || node === planPanel) return;
      node = node.parentNode as HTMLElement | null;
    }
    closePlanPanel();
  });
}
