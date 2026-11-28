/**
 * Where the window was, remembered between launches.
 *
 * Every launch used to open a 1240×820 window in the middle of the primary
 * screen, whatever size it had been left at. The bounds are now stored when
 * the window closes and restored when it opens — but only after checking that
 * they still land on a screen: a window saved on a monitor that is no longer
 * connected would otherwise open where nobody can see or reach it.
 *
 * Pure functions plus two best-effort file helpers, like `recentWorkspace.ts`:
 * a state that cannot be read or written costs a default size, never a launch.
 */
import { readFile, writeFile } from "node:fs/promises";

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_WIDTH = 760;
export const MIN_HEIGHT = 560;
export const DEFAULT_WINDOW_STATE: WindowState = { width: 1280, height: 860, maximized: false };

/** How much of the window's top edge must be on a screen for it to count as reachable. */
const VISIBLE_MARGIN = 80;

function finiteInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;
}

/**
 * Validate a stored state against the screens that exist now.
 *
 * Sizes are clamped to the minimum the layout needs and to the largest screen;
 * a position is kept only if enough of the title bar would fall on some screen
 * to grab it, and dropped otherwise so the window opens centred.
 */
export function restoreWindowState(stored: unknown, screens: readonly WorkArea[]): WindowState {
  if (!stored || typeof stored !== "object") return { ...DEFAULT_WINDOW_STATE };
  const record = stored as Record<string, unknown>;
  const largest = screens.reduce(
    (best, screen) => ({ width: Math.max(best.width, screen.width), height: Math.max(best.height, screen.height) }),
    { width: DEFAULT_WINDOW_STATE.width, height: DEFAULT_WINDOW_STATE.height },
  );
  const width = Math.min(Math.max(finiteInteger(record.width) ?? DEFAULT_WINDOW_STATE.width, MIN_WIDTH), largest.width);
  const height = Math.min(Math.max(finiteInteger(record.height) ?? DEFAULT_WINDOW_STATE.height, MIN_HEIGHT), largest.height);
  const state: WindowState = { width, height, maximized: record.maximized === true };
  const x = finiteInteger(record.x);
  const y = finiteInteger(record.y);
  if (x !== undefined && y !== undefined) {
    const reachable = screens.some((screen) =>
      x + width - VISIBLE_MARGIN >= screen.x &&
      x + VISIBLE_MARGIN <= screen.x + screen.width &&
      y >= screen.y &&
      y + VISIBLE_MARGIN / 2 <= screen.y + screen.height,
    );
    if (reachable) {
      state.x = x;
      state.y = y;
    }
  }
  return state;
}

/** The stored state, validated; the default when there is none or it is unreadable. */
export async function readWindowState(path: string, screens: readonly WorkArea[]): Promise<WindowState> {
  try {
    return restoreWindowState(JSON.parse(await readFile(path, "utf8")), screens);
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}

/** Record the window's normal (unmaximised) bounds and whether it was maximised. */
export async function writeWindowState(path: string, state: WindowState): Promise<void> {
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}
