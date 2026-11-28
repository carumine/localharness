/**
 * The actions: click, type, select, upload, keys. Written against a minimal
 * page interface (send a CDP command, listen to an event) so a driver built on
 * another library could replace this module without touching the tools, the
 * policy, the journal or the report.
 *
 * The click is the fragile part on PrimeNG pages (animated overlays, masks,
 * dialogs that slide in), so it is defensive: scroll into view, wait until two
 * reads one frame apart give the same box, hit-test the centre, and when
 * something else is on top, retry for 2 s and then say what covers the element
 * (COVERED: "covered by div.p-dialog-mask") — an answer a model can act on.
 */

import { ToolArgumentError, ToolCancelledError } from "../common.js";
import { waitForEvent, type CdpEventListener } from "./cdp/pipe.js";
import { ELEMENT_INFO, FILES_ON_CHANGE, HIT_CHECK, READ_VALUE, SELECT_ALL, SELECT_NATIVE, VISIBLE_CONTAINER } from "./pageScripts.js";
import { findByBackend, findByRoleName, type PageView, type RefRegistry } from "./snapshot.js";

/** CDP scoped to the page's session. */
export interface PageLike {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  on(method: string, listener: CdpEventListener): () => void;
}

export interface ActionContext {
  page: PageLike;
  refs: RefRegistry;
  /** A fresh reduced view of the whole page (interactive mode, no modal focus needed). */
  takeView(): Promise<PageView>;
  signal?: AbortSignal;
}

export interface Target {
  backendNodeId: number;
  objectId: string;
  role: string;
  name: string;
  nth: number;
  count: number;
  ref?: string;
  /** Set when a stale reference was found again by role and name. */
  refound?: string;
}

export interface ElementInfo {
  tag: string;
  type: string;
  password: boolean;
  file: boolean;
  select: boolean;
  multiple: boolean;
  connected: boolean;
  editable: boolean;
}

const COVER_RETRY_MS = 2_000;
const FRAME_MS = 32;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ToolCancelledError("the browser action"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ToolCancelledError("the browser action"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ToolCancelledError("the browser action");
}

async function callOn<T>(page: PageLike, objectId: string, declaration: string, args: unknown[] = []): Promise<T> {
  const result = await page.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration: declaration,
      arguments: args.map((arg) =>
        typeof arg === "object" && arg !== null && "objectId" in arg ? arg : { value: arg },
      ),
      returnByValue: true,
      awaitPromise: true,
    },
  );
  if (result.exceptionDetails) {
    throw new ToolArgumentError("PAGE_SCRIPT_FAILED", `the page refused the call: ${result.exceptionDetails.text ?? "exception"}`);
  }
  return result.result?.value as T;
}

export function elementInfo(page: PageLike, objectId: string): Promise<ElementInfo> {
  return callOn<ElementInfo>(page, objectId, ELEMENT_INFO);
}

async function objectFor(page: PageLike, backendNodeId: number): Promise<string | undefined> {
  try {
    const resolved = await page.send<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId });
    return resolved.object?.objectId;
  } catch {
    return undefined;
  }
}

/**
 * The element a `ref` (or a CSS `selector`, the escape hatch) names. A
 * reference whose node is gone is looked up once by role, name and position:
 * found once, the action goes on and says so; otherwise STALE_REF with the
 * candidates.
 */
export async function resolveTarget(ctx: ActionContext, locator: { ref?: string; selector?: string }): Promise<Target> {
  const { page, refs } = ctx;
  if (locator.ref !== undefined && locator.ref.trim() !== "") {
    const ref = locator.ref.trim();
    const meta = refs.lookup(ref);
    if (meta === undefined) {
      throw new ToolArgumentError("UNKNOWN_REF", `${ref} is not a reference of this session: take a browser_snapshot and use a ref it shows`);
    }
    const objectId = await objectFor(page, meta.backendNodeId);
    if (objectId !== undefined) {
      const info = await elementInfo(page, objectId).catch(() => undefined);
      if (info?.connected) return { ...meta, objectId, ref };
    }
    const view = await ctx.takeView();
    const candidates = findByRoleName(view, meta.role, meta.name).filter((node) => node.backendNodeId !== undefined);
    const pick =
      candidates.length === 1 ? candidates[0] : candidates.length === meta.count ? candidates[meta.nth] : undefined;
    if (pick?.backendNodeId !== undefined) {
      const fresh = await objectFor(page, pick.backendNodeId);
      if (fresh !== undefined) {
        refs.rebind(ref, pick.backendNodeId);
        return {
          backendNodeId: pick.backendNodeId,
          objectId: fresh,
          role: pick.role,
          name: pick.name,
          nth: pick.nth,
          count: pick.count,
          ref,
          refound: `${ref} was re-created by the page and found again as ${meta.role} "${meta.name}"`,
        };
      }
    }
    const listed = candidates
      .slice(0, 5)
      .map((node) => `${node.role} "${node.name}" [${refs.refFor(node.backendNodeId as number, { role: node.role, name: node.name, nth: node.nth, count: node.count })}]`);
    throw new ToolArgumentError(
      "STALE_REF",
      `${ref} (${meta.role} "${meta.name}") is no longer on the page` +
        (listed.length > 0 ? `; candidates: ${listed.join(", ")}` : "; take a new browser_snapshot"),
    );
  }
  if (locator.selector !== undefined && locator.selector.trim() !== "") {
    const selector = locator.selector.trim();
    const evaluated = await page.send<{ result?: { objectId?: string; subtype?: string } }>("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
    });
    const objectId = evaluated.result?.objectId;
    if (objectId === undefined || evaluated.result?.subtype !== "node") {
      throw new ToolArgumentError("NOT_FOUND", `no element matches the selector ${JSON.stringify(selector)}`);
    }
    const described = await page.send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId });
    const backendNodeId = described.node?.backendNodeId;
    if (backendNodeId === undefined) throw new ToolArgumentError("NOT_FOUND", `the selector ${selector} names no element`);
    const view = await ctx.takeView();
    const node = findByBackend(view, backendNodeId);
    return {
      backendNodeId,
      objectId,
      role: node?.role ?? "element",
      name: node?.name ?? selector,
      nth: node?.nth ?? 0,
      count: node?.count ?? 1,
    };
  }
  throw new ToolArgumentError("INVALID_ARGS", "give ref (from browser_snapshot) or selector");
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(page: PageLike, backendNodeId: number): Promise<Box | undefined> {
  try {
    const { quads } = await page.send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId });
    const quad = quads?.[0];
    if (!quad || quad.length < 8) return undefined;
    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  } catch {
    return undefined;
  }
}

function sameBox(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

/** The visible container to click for a visually hidden control, or undefined when the element itself is drawn. */
async function visibleContainer(page: PageLike, objectId: string): Promise<{ backendNodeId: number; objectId: string } | undefined> {
  try {
    const result = await page.send<{ result?: { objectId?: string; subtype?: string } }>("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: VISIBLE_CONTAINER,
      returnByValue: false,
    });
    const container = result.result?.objectId;
    if (container === undefined || result.result?.subtype !== "node") return undefined;
    const described = await page.send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId: container });
    const backendNodeId = described.node?.backendNodeId;
    return backendNodeId === undefined ? undefined : { backendNodeId, objectId: container };
  } catch {
    return undefined;
  }
}

/** How far the page is scrolled, in CSS pixels. */
async function scrollOffset(page: PageLike): Promise<{ x: number; y: number }> {
  try {
    const metrics = await page.send<{ cssLayoutViewport?: { pageX?: number; pageY?: number }; cssVisualViewport?: { pageX?: number; pageY?: number } }>(
      "Page.getLayoutMetrics",
    );
    const viewport = metrics.cssLayoutViewport ?? metrics.cssVisualViewport;
    return { x: viewport?.pageX ?? 0, y: viewport?.pageY ?? 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

/** Where a click on the target lands, once its box is stable and nothing covers it. */
export async function clickPoint(ctx: ActionContext, target: Target): Promise<{ x: number; y: number; waitedMs: number }> {
  const { page, signal } = ctx;
  // A visually hidden control (1x1, clipped) is clicked through its visible container, as a user would.
  const aim = (await visibleContainer(page, target.objectId)) ?? target;
  await page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: aim.backendNodeId }).catch(() => undefined);
  const started = Date.now();
  let cover = "";
  let lastBox: Box | undefined;
  for (;;) {
    checkAbort(signal);
    const first = await boxOf(page, aim.backendNodeId);
    if (first === undefined || first.width <= 0 || first.height <= 0) {
      if (Date.now() - started > COVER_RETRY_MS) {
        throw new ToolArgumentError("NOT_VISIBLE", `${target.role} "${target.name}" has no box on screen (hidden or not rendered)`);
      }
      await sleep(100, signal);
      continue;
    }
    await sleep(FRAME_MS, signal);
    const second = await boxOf(page, aim.backendNodeId);
    lastBox = second ?? first;
    if (second !== undefined && sameBox(first, second)) {
      const x = second.x + second.width / 2;
      const y = second.y + second.height / 2;
      // DOM.getNodeForLocation takes document coordinates, the quads and the mouse events viewport ones: without the
      // scroll offset every element below the first screen read as covered by whatever sat higher up (measured on
      // a PrimeNG paginator, 28/11/2026).
      const scroll = await scrollOffset(page);
      const hit = await page
        .send<{ backendNodeId?: number }>("DOM.getNodeForLocation", {
          x: Math.round(x + scroll.x),
          y: Math.round(y + scroll.y),
          includeUserAgentShadowDOM: false,
        })
        .catch(() => ({ backendNodeId: undefined }));
      const hitObject = hit.backendNodeId === undefined ? undefined : await objectFor(page, hit.backendNodeId);
      const check = await callOn<{ ok: boolean; cover?: string }>(
        page,
        aim.objectId,
        HIT_CHECK,
        [hitObject === undefined ? null : { objectId: hitObject }],
      );
      if (check?.ok) return { x, y, waitedMs: Date.now() - started };
      cover = check?.cover ?? "another element";
    }
    if (Date.now() - started > COVER_RETRY_MS) break;
    await sleep(100, signal);
  }
  throw new ToolArgumentError(
    "COVERED",
    cover !== ""
      ? `${target.role} "${target.name}" is covered by ${cover} (waited ${COVER_RETRY_MS} ms); close or wait for what is on top`
      : `${target.role} "${target.name}" kept moving for ${COVER_RETRY_MS} ms${lastBox ? "" : ""}; wait for the animation and retry`,
  );
}

export async function click(ctx: ActionContext, target: Target, options: { double?: boolean } = {}): Promise<{ waitedMs: number }> {
  const { x, y, waitedMs } = await clickPoint(ctx, target);
  const { page } = ctx;
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  if (options.double) {
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 2 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 2 });
  }
  return { waitedMs };
}

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageDown: { code: "PageDown", keyCode: 34 },
  PageUp: { code: "PageUp", keyCode: 33 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

export const KEY_NAMES = Object.keys(KEYS);

export async function pressKey(page: PageLike, key: string): Promise<void> {
  const spec = KEYS[key];
  if (spec === undefined) {
    throw new ToolArgumentError("INVALID_ARGS", `unknown key ${JSON.stringify(key)} (known: ${KEY_NAMES.join(", ")})`);
  }
  const keyName = key === "Space" ? " " : key;
  const base = { key: keyName, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
  await page.send("Input.dispatchKeyEvent", {
    type: spec.text ? "keyDown" : "rawKeyDown",
    ...base,
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

export interface TypeRequest {
  content?: string;
  /** True when `content` is a secret's value: it is never read back, only its length. */
  secret?: boolean;
  key?: string;
  clear: boolean;
  submit: boolean;
  slowly: boolean;
}

export interface ReadBack {
  kind: string;
  value?: string;
  length?: number;
  labels?: string[];
  files?: number;
  names?: string[];
  checked?: boolean;
  /** The files were seen on the change event, and the page emptied the input afterwards. */
  reset?: boolean;
}

export async function readValue(page: PageLike, objectId: string): Promise<ReadBack | undefined> {
  return callOn<ReadBack>(page, objectId, READ_VALUE).catch(() => undefined);
}

export async function typeInto(
  ctx: ActionContext,
  target: Target,
  request: TypeRequest,
  options: { allowLiteralPasswords: boolean },
): Promise<{ readBack?: ReadBack; info: ElementInfo }> {
  const { page, signal } = ctx;
  const info = await elementInfo(page, target.objectId);
  if (request.content !== undefined && !request.secret && info.password && !options.allowLiteralPasswords) {
    throw new ToolArgumentError(
      "PASSWORD_AS_TEXT",
      `${target.role} "${target.name}" is a password field: use secret="<NAME>" so the value never enters the conversation`,
    );
  }
  await page.send("DOM.focus", { backendNodeId: target.backendNodeId }).catch(async () => {
    // Some custom widgets are focusable only through a click.
    await click(ctx, target);
  });
  if (request.content !== undefined) {
    if (request.clear) await callOn(page, target.objectId, SELECT_ALL);
    if (request.content === "") {
      if (request.clear) await pressKey(page, "Delete");
    } else if (request.slowly) {
      for (const char of request.content) {
        checkAbort(signal);
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char, unmodifiedText: char });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
      }
    } else {
      // The last character goes as a real key press: widgets that ignore an `input` event not preceded by a keydown
      // (PrimeNG DatePicker reads the field only then) still parse the whole value, and Angular's value accessor sees
      // the same final text. Measured on PrimeNG 21 DatePicker, 28/11/2026.
      const chars = Array.from(request.content);
      const last = chars.pop() as string;
      if (chars.length > 0) await page.send("Input.insertText", { text: chars.join("") });
      if (last === "\n" || last === "\r") {
        await page.send("Input.insertText", { text: last });
      } else {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: last, text: last, unmodifiedText: last });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: last });
      }
    }
  }
  if (request.key !== undefined) await pressKey(page, request.key);
  if (request.submit) await pressKey(page, "Enter");
  const readBack = request.content === undefined ? undefined : await readValue(page, target.objectId);
  return { ...(readBack ? { readBack } : {}), info };
}

/** Choose options by visible label: a native select, or an ARIA combo opened, picked and closed. */
export async function selectOptions(
  ctx: ActionContext,
  target: Target,
  labels: string[],
): Promise<{ chosen: string[]; native: boolean; readBack?: ReadBack }> {
  const { page, signal } = ctx;
  const info = await elementInfo(page, target.objectId);
  if (info.select) {
    const result = await callOn<{ missing: string[]; available: string[] }>(page, target.objectId, SELECT_NATIVE, [labels]);
    if (result.missing.length > 0) {
      throw new ToolArgumentError(
        "OPTION_NOT_FOUND",
        `no option ${result.missing.map((label) => JSON.stringify(label)).join(", ")} in ${target.role} "${target.name}"; available: ${result.available.join(" | ")}`,
      );
    }
    const readBack = await readValue(page, target.objectId);
    return { chosen: labels, native: true, ...(readBack ? { readBack } : {}) };
  }
  // ARIA combo: open, wait for the options, click each by text, close.
  await click(ctx, target);
  const norm = (value: string) => value.replace(/\s+/gu, " ").trim().toLowerCase();
  const chosen: string[] = [];
  for (const label of labels) {
    let option: ReturnType<typeof findByBackend>;
    let available: string[] = [];
    const deadline = Date.now() + 2_000;
    for (;;) {
      checkAbort(signal);
      const view = await ctx.takeView();
      const options = view.all.filter((node) => node.role === "option" && node.backendNodeId !== undefined);
      available = options.map((node) => node.name);
      option = options.find((node) => norm(node.name) === norm(label)) ?? options.find((node) => norm(node.name).includes(norm(label)));
      if (option || Date.now() > deadline) break;
      await sleep(100, signal);
    }
    if (!option || option.backendNodeId === undefined) {
      await pressKey(page, "Escape").catch(() => undefined);
      throw new ToolArgumentError(
        "OPTION_NOT_FOUND",
        available.length === 0
          ? `clicking ${target.role} "${target.name}" showed no options within 2 s`
          : `no option ${JSON.stringify(label)} in ${target.role} "${target.name}"; available: ${available.slice(0, 30).join(" | ")}`,
      );
    }
    const objectId = await objectFor(page, option.backendNodeId);
    if (objectId === undefined) throw new ToolArgumentError("STALE_REF", `the option "${option.name}" vanished before the click`);
    await click(ctx, { ...option, backendNodeId: option.backendNodeId, objectId });
    chosen.push(option.name);
  }
  // A multi-select stays open; a single select closes itself, and Escape on a closed one is harmless.
  if (labels.length > 1 || info.multiple) await pressKey(page, "Escape").catch(() => undefined);
  return { chosen, native: false };
}

/** Set the files and read them back; when the page empties the input in its change handler, what the event saw counts. */
async function setFiles(page: PageLike, backendNodeId: number, objectId: string | undefined, files: string[]): Promise<ReadBack | undefined> {
  const seen =
    objectId === undefined ? Promise.resolve(undefined) : callOn<ReadBack | null>(page, objectId, FILES_ON_CHANGE, [1_500]).catch(() => undefined);
  await page.send("DOM.setFileInputFiles", { files, backendNodeId });
  const after = objectId === undefined ? undefined : await readValue(page, objectId);
  if ((after?.files ?? 0) >= files.length) return after;
  const onChange = await seen;
  return onChange?.files === files.length ? { ...onChange, reset: true } : after;
}

/** Hand files to a file input, directly or through the chooser a button opens. */
export async function uploadFiles(
  ctx: ActionContext,
  target: Target,
  files: string[],
): Promise<{ readBack?: ReadBack; through: "input" | "chooser" }> {
  const { page } = ctx;
  const info = await elementInfo(page, target.objectId);
  if (info.file) {
    const readBack = await setFiles(page, target.backendNodeId, target.objectId, files);
    return { ...(readBack ? { readBack } : {}), through: "input" };
  }
  await page.send("Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    const opened = waitForEvent(page, "Page.fileChooserOpened", 5_000);
    await click(ctx, target);
    const event = await opened;
    const backendNodeId = typeof event?.backendNodeId === "number" ? event.backendNodeId : undefined;
    if (backendNodeId === undefined) {
      throw new ToolArgumentError(
        "NO_FILE_CHOOSER",
        `clicking ${target.role} "${target.name}" opened no file chooser in 5 s: use the ref of the file input (browser_snapshot lists hidden file inputs as file)`,
      );
    }
    const input = await objectFor(page, backendNodeId);
    const readBack = await setFiles(page, backendNodeId, input, files);
    return { ...(readBack ? { readBack } : {}), through: "chooser" };
  } finally {
    await page.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
  }
}
