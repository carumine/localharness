/**
 * BrowserSessionManager: one browser, one tab, per chat.
 *
 * The manager is the host-owned lifecycle, like BackgroundProcessManager: it
 * launches the browser on the first `browser_open`, keeps it across turns, and
 * closes it on `browser_close`, at the end of the chat (closeAll, called where
 * the hosts close their process manager), or after `browser.idleCloseMs`
 * without a call. Stop cancels the action in progress and leaves the browser
 * open: after a stop one usually wants to look at the page and go on.
 *
 * The session watches everything the report needs, from the host side: the
 * network (method, path, status, duration — never bodies or headers), the
 * console, JavaScript dialogs (accepted and reported), downloads, popups
 * (closed and reported) and the requests the origin guard blocked.
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { BrowserConfig } from "@localharness/core";
import { resolveWritableWithinWorkspace, ToolArgumentError } from "../common.js";
import { checkAbort, sleep, type ActionContext, type PageLike, type Target } from "./actions.js";
import { findBrowser, launchBrowser, type FoundBrowser, type LaunchedBrowser, type LaunchOptions } from "./cdp/launch.js";
import { waitForEvent, type CdpConnection, type CdpEventListener } from "./cdp/pipe.js";
import { Journal, portableLocator, type JournalStep } from "./journal.js";
import { OriginGuard } from "./origins.js";
import { PAGE_INFO, PAGE_TEXT, SUPPLEMENT_INFO, SUPPLEMENT_SELECTORS, supplementExpression } from "./pageScripts.js";
import { redactUrl, SecretStore } from "./secrets.js";
import {
  buildPageView,
  describeChanges,
  diffState,
  RefRegistry,
  renderSnapshot,
  type AxNode,
  type DomExtra,
  type PageView,
  type SnapshotMode,
} from "./snapshot.js";

export interface BrowserSessionOptions {
  workspaceRoot: string;
  config: BrowserConfig;
  /** The test credentials; default: loaded from the profile on first use. */
  secrets?: SecretStore;
  /** Seams for tests: where the browser is, and how it starts. */
  locate?: () => FoundBrowser;
  launch?: (options: LaunchOptions) => Promise<LaunchedBrowser>;
}

export interface NetworkEntry {
  requestId: string;
  method: string;
  url: string;
  type: string;
  startedAt: number;
  endedAt?: number;
  status?: number;
  failed?: string;
}

export interface ConsoleEntry {
  level: "error" | "warn" | "info";
  text: string;
}

export interface DownloadEntry {
  name: string;
  bytes: number;
  state: "in progress" | "completed" | "canceled";
  guid: string;
}

export const VIEWPORTS: Record<string, { width: number; height: number; mobile: boolean }> = {
  desktop: { width: 1366, height: 900, mobile: false },
  mobile: { width: 390, height: 844, mobile: true },
};

const TRACKED_TYPES = new Set(["XHR", "Fetch", "Document"]);
const MAX_DOWNLOADS = 20;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const MAX_EMBEDS = 12;
const RETRYABLE_NAVIGATION = /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_CLOSED/u;

export function parseViewport(value: unknown): { width: number; height: number; mobile: boolean } {
  if (value === undefined || value === null || value === "") return VIEWPORTS.desktop!;
  if (typeof value !== "string") throw new ToolArgumentError("INVALID_ARGS", "viewport must be desktop, mobile or WIDTHxHEIGHT");
  const named = VIEWPORTS[value];
  if (named) return named;
  const match = /^(\d{3,4})x(\d{3,4})$/u.exec(value.trim());
  if (!match) throw new ToolArgumentError("INVALID_ARGS", `viewport must be desktop, mobile or WIDTHxHEIGHT, got ${JSON.stringify(value)}`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 200 || height < 200 || width > 3840 || height > 2160) {
    throw new ToolArgumentError("INVALID_ARGS", "viewport must be between 200x200 and 3840x2160");
  }
  return { width, height, mobile: false };
}

/** `GET /api/x 200 (41 ms)`: the path for the page's own origin, the origin otherwise; queries counted. */
export function formatRequest(entry: NetworkEntry, pageOrigin: string | undefined): string {
  let where = entry.url;
  try {
    const url = new URL(entry.url);
    where = (url.origin === pageOrigin ? "" : url.origin) + redactUrl(url.pathname + url.search);
  } catch {
    where = redactUrl(entry.url);
  }
  const outcome =
    entry.failed !== undefined
      ? `failed ${entry.failed}`
      : entry.status !== undefined
        ? String(entry.status)
        : "in progress";
  const duration = entry.endedAt !== undefined ? ` (${Math.max(0, Math.round(entry.endedAt - entry.startedAt))} ms)` : "";
  return `${entry.method} ${where} ${outcome}${duration}`;
}

class PageHandle implements PageLike {
  constructor(
    private readonly cdp: CdpConnection,
    readonly sessionId: string,
  ) {}

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    return this.cdp.send<T>(method, params, { sessionId: this.sessionId, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  }

  on(method: string, listener: CdpEventListener): () => void {
    return this.cdp.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) listener(params, sessionId);
    });
  }
}

export interface ActionOutcome {
  /** What the host did, one line: `click on button "Save" [e45]`. */
  ok: string;
  target?: Target;
  /** Extra lines after the standard ones (read-back, re-found ref). */
  notes?: string[];
}

export interface ActionReport {
  text: string;
  step: JournalStep;
}

/** One live browser: its process, its tab and everything observed in it. */
export class BrowserSession {
  readonly refs = new RefRegistry();
  readonly journal = new Journal();
  readonly network: NetworkEntry[] = [];
  readonly consoleEntries: ConsoleEntry[] = [];
  readonly blocked: string[] = [];
  readonly dialogs: string[] = [];
  readonly popups: string[] = [];
  readonly downloads = new Map<string, DownloadEntry>();
  /** JPEG copies of the screenshots, base64, for report.html. */
  readonly embeds = new Map<string, string>();
  readonly startedAt = Date.now();
  snapshots = 0;
  screenshots = 0;
  reportWritten = false;
  /** Index into `network` where the last action started (browser_wait looks from there). */
  actionNetworkStart = 0;
  /** Index into `consoleEntries` read by the last browser_logs (since=last). */
  logsConsoleMark = 0;
  logsNetworkMark = 0;
  private readonly inflight = new Map<string, NetworkEntry>();
  private readonly byRequest = new Map<string, NetworkEntry>();
  private mainFrameId: string | undefined;
  private documentStatus: number | undefined;
  private folder: string | undefined;
  url = "about:blank";
  title = "";
  /** The secret mask, applied to console text as it is captured. */
  mask: (text: string) => string = (text) => text;

  private constructor(
    readonly launched: LaunchedBrowser,
    readonly page: PageHandle,
    private readonly targetId: string,
    readonly guard: OriginGuard,
    private readonly options: BrowserSessionOptions,
  ) {}

  static async start(launched: LaunchedBrowser, guard: OriginGuard, options: BrowserSessionOptions): Promise<BrowserSession> {
    const cdp = launched.cdp;
    const { targetInfos } = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>("Target.getTargets");
    let targetId = targetInfos?.find((info) => info.type === "page")?.targetId;
    if (targetId === undefined) {
      targetId = (await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId;
    }
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const page = new PageHandle(cdp, sessionId);
    const session = new BrowserSession(launched, page, targetId, guard, options);
    await session.wire();
    return session;
  }

  private get config(): BrowserConfig {
    return this.options.config;
  }

  private pageOrigin(): string | undefined {
    try {
      return new URL(this.url).origin;
    } catch {
      return undefined;
    }
  }

  private push<T>(list: T[], value: T): void {
    list.push(value);
    if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
  }

  private async wire(): Promise<void> {
    const { page, launched, guard } = this;
    const cdp = launched.cdp;

    // Layer 2 of the origin guard, on every target of the tab (workers, frames).
    cdp.on("Fetch.requestPaused", (params, sessionId) => {
      const requestId = String(params.requestId ?? "");
      const request = (params.request ?? {}) as { url?: string; method?: string };
      const url = String(request.url ?? "");
      if (guard.isAllowed(url)) {
        void cdp.send("Fetch.continueRequest", { requestId }, { ...(sessionId ? { sessionId } : {}) }).catch(() => undefined);
      } else {
        this.push(this.blocked, `${request.method ?? "GET"} ${redactUrl(url)}`);
        void cdp
          .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, { ...(sessionId ? { sessionId } : {}) })
          .catch(() => undefined);
      }
    });
    cdp.on("Target.attachedToTarget", (params, parentSession) => {
      if (parentSession !== page.sessionId) return;
      const child = String(params.sessionId ?? "");
      void (async () => {
        await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, { sessionId: child }).catch(() => undefined);
        await cdp.send("Runtime.runIfWaitingForDebugger", {}, { sessionId: child }).catch(() => undefined);
      })();
    });
    // Popups and new tabs: closed and reported; the session drives one tab.
    cdp.on("Target.targetCreated", (params) => {
      const info = (params.targetInfo ?? {}) as { targetId?: string; type?: string; url?: string };
      if (info.type === "page" && info.targetId && info.targetId !== this.targetId) {
        this.push(this.popups, redactUrl(String(info.url ?? "")));
        void cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => undefined);
      }
    });
    cdp.on("Browser.downloadWillBegin", (params) => {
      const guid = String(params.guid ?? "");
      const name = String(params.suggestedFilename ?? "download");
      const total = [...this.downloads.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      if (this.downloads.size >= MAX_DOWNLOADS || total >= MAX_DOWNLOAD_BYTES) {
        void cdp.send("Browser.cancelDownload", { guid }).catch(() => undefined);
        this.downloads.set(guid, { guid, name, bytes: 0, state: "canceled" });
        return;
      }
      this.downloads.set(guid, { guid, name, bytes: 0, state: "in progress" });
    });
    cdp.on("Browser.downloadProgress", (params) => {
      const entry = this.downloads.get(String(params.guid ?? ""));
      if (!entry) return;
      entry.bytes = Number(params.receivedBytes ?? entry.bytes) || entry.bytes;
      if (params.state === "completed") entry.state = "completed";
      else if (params.state === "canceled") entry.state = "canceled";
    });

    page.on("Network.requestWillBeSent", (params) => {
      const requestId = String(params.requestId ?? "");
      const request = (params.request ?? {}) as { url?: string; method?: string };
      const redirect = params.redirectResponse as { status?: number } | undefined;
      const previous = this.byRequest.get(requestId);
      if (previous && redirect) {
        previous.status = redirect.status;
        previous.endedAt = Date.now();
        this.inflight.delete(requestId);
      }
      const entry: NetworkEntry = {
        requestId,
        method: String(request.method ?? "GET"),
        url: String(request.url ?? ""),
        type: String(params.type ?? "Other"),
        startedAt: Date.now(),
      };
      this.push(this.network, entry);
      this.byRequest.set(requestId, entry);
      if (TRACKED_TYPES.has(entry.type)) this.inflight.set(requestId, entry);
    });
    page.on("Network.responseReceived", (params) => {
      const entry = this.byRequest.get(String(params.requestId ?? ""));
      const response = (params.response ?? {}) as { status?: number; url?: string };
      if (entry) entry.status = response.status;
      if (params.type === "Document" && (this.mainFrameId === undefined || params.frameId === this.mainFrameId)) {
        this.documentStatus = response.status;
      }
    });
    page.on("Network.loadingFinished", (params) => {
      const requestId = String(params.requestId ?? "");
      const entry = this.byRequest.get(requestId);
      if (entry) entry.endedAt = Date.now();
      this.inflight.delete(requestId);
    });
    page.on("Network.loadingFailed", (params) => {
      const requestId = String(params.requestId ?? "");
      const entry = this.byRequest.get(requestId);
      if (entry) {
        entry.endedAt = Date.now();
        entry.failed = params.blockedReason !== undefined ? "blocked" : String(params.errorText ?? "error");
      }
      this.inflight.delete(requestId);
    });
    page.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params.type ?? "log");
      const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      const text = args
        .map((arg) => (arg.value !== undefined ? (typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value)) : (arg.description ?? "")))
        .join(" ")
        .slice(0, 500);
      const level = type === "error" || type === "assert" ? "error" : type === "warning" ? "warn" : "info";
      this.push(this.consoleEntries, { level, text: this.mask(text) });
    });
    page.on("Runtime.exceptionThrown", (params) => {
      const details = (params.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string } };
      const text = (details.exception?.description ?? details.text ?? "uncaught exception").split("\n")[0] ?? "";
      this.push(this.consoleEntries, { level: "error", text: this.mask(text.slice(0, 500)) });
    });
    page.on("Log.entryAdded", (params) => {
      const entry = (params.entry ?? {}) as { level?: string; text?: string; url?: string };
      if (entry.level !== "error" && entry.level !== "warning") return;
      const text = `${entry.text ?? ""}${entry.url ? ` (${redactUrl(entry.url)})` : ""}`.slice(0, 500);
      this.push(this.consoleEntries, { level: entry.level === "error" ? "error" : "warn", text: this.mask(text) });
    });
    page.on("Page.javascriptDialogOpening", (params) => {
      this.push(this.dialogs, this.mask(`${String(params.type ?? "alert")} "${String(params.message ?? "").slice(0, 200)}"`));
      void page.send("Page.handleJavaScriptDialog", { accept: true, promptText: "" }).catch(() => undefined);
    });
    page.on("Page.frameNavigated", (params) => {
      const frame = (params.frame ?? {}) as { id?: string; parentId?: string; url?: string };
      if (frame.parentId === undefined) {
        this.mainFrameId = frame.id ?? this.mainFrameId;
        this.url = String(frame.url ?? this.url);
      }
    });
    page.on("Page.navigatedWithinDocument", (params) => {
      if (params.frameId === this.mainFrameId) this.url = String(params.url ?? this.url);
    });

    await Promise.all([
      page.send("Page.enable"),
      page.send("Runtime.enable"),
      page.send("Network.enable"),
      page.send("DOM.enable"),
      page.send("Log.enable"),
      page.send("Accessibility.enable"),
      page.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }),
      page.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      cdp.send("Target.setDiscoverTargets", { discover: true }),
    ]);
    const tree = await page.send<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree").catch(() => ({ frameTree: undefined }));
    this.mainFrameId = tree.frameTree?.frame?.id;
    if (this.config.ignoreHttpsErrors) {
      await cdp.send("Security.setIgnoreCertificateErrors", { ignore: true }).catch(() => undefined);
    }
  }

  /** The session's output folder in the workspace, created on first use. */
  async outputFolder(slugHint?: string): Promise<string> {
    if (this.folder !== undefined) return this.folder;
    const stamp = new Date(this.startedAt);
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}`;
    const slug =
      (slugHint ?? "session")
        .toLowerCase()
        .replace(/^https?:\/\//u, "")
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-+|-+$/gu, "")
        .slice(0, 40) || "session";
    let name = `${date}-${slug}`;
    for (let attempt = 2; ; attempt += 1) {
      const candidate = await resolveWritableWithinWorkspace(this.options.workspaceRoot, join(this.config.outputDir, name));
      const exists = await stat(candidate).then(
        () => true,
        () => false,
      );
      if (!exists) {
        await mkdir(join(candidate, "downloads"), { recursive: true });
        this.folder = candidate;
        await this.launched.cdp
          .send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: join(candidate, "downloads"), eventsEnabled: true })
          .catch(() => undefined);
        return candidate;
      }
      name = `${date}-${slug}-${attempt}`;
    }
  }

  /** Workspace-relative path, with forward slashes. */
  relative(path: string): string {
    return relative(this.options.workspaceRoot, path).split(sep).join("/");
  }

  async refreshInfo(): Promise<void> {
    const info = await this.evaluate<{ url?: string; title?: string }>(PAGE_INFO).catch(() => undefined);
    if (info?.url) this.url = info.url;
    if (info?.title !== undefined) this.title = info.title;
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.page.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new ToolArgumentError("PAGE_SCRIPT_FAILED", "the page refused the evaluation");
    return result.result?.value as T;
  }

  /** The accessibility tree plus the DOM supplement, reduced. */
  async view(mode: SnapshotMode = "interactive"): Promise<PageView> {
    const { nodes } = await this.page.send<{ nodes?: AxNode[] }>("Accessibility.getFullAXTree", {});
    const extras = await this.supplement().catch(() => [] as DomExtra[]);
    return buildPageView(nodes ?? [], extras, mode);
  }

  private async supplement(): Promise<DomExtra[]> {
    const group = "lh-supplement";
    const selectors = [...SUPPLEMENT_SELECTORS, ...this.config.extraInteractive];
    const evaluated = await this.page.send<{ result?: { objectId?: string } }>("Runtime.evaluate", {
      expression: supplementExpression(selectors),
      objectGroup: group,
    });
    const arrayId = evaluated.result?.objectId;
    if (arrayId === undefined) return [];
    try {
      const infos = await this.page.send<{ result?: { value?: Array<Omit<DomExtra, "backendNodeId">> } }>("Runtime.callFunctionOn", {
        objectId: arrayId,
        functionDeclaration: SUPPLEMENT_INFO,
        returnByValue: true,
      });
      const properties = await this.page.send<{ result?: Array<{ name: string; value?: { objectId?: string } }> }>(
        "Runtime.getProperties",
        { objectId: arrayId, ownProperties: true },
      );
      const list = infos.result?.value ?? [];
      const extras: DomExtra[] = [];
      for (const property of properties.result ?? []) {
        const index = Number(property.name);
        if (!Number.isInteger(index) || property.value?.objectId === undefined) continue;
        const info = list[index];
        if (!info) continue;
        const described = await this.page.send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", {
          objectId: property.value.objectId,
        });
        const backendNodeId = described.node?.backendNodeId;
        if (backendNodeId !== undefined) extras.push({ ...info, backendNodeId });
      }
      return extras;
    } finally {
      await this.page.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => undefined);
    }
  }

  actionContext(signal?: AbortSignal): ActionContext {
    return { page: this.page, refs: this.refs, takeView: () => this.view("interactive"), ...(signal ? { signal } : {}) };
  }

  /** No fetch/XHR/document in flight for settleMs, at most settleMaxMs. */
  async settle(signal?: AbortSignal): Promise<{ waitedMs: number; stillRunning: NetworkEntry[] }> {
    const started = Date.now();
    let quietSince: number | undefined;
    for (;;) {
      checkAbort(signal);
      const now = Date.now();
      if (this.inflight.size === 0) {
        quietSince ??= now;
        if (now - quietSince >= this.config.settleMs) break;
      } else {
        quietSince = undefined;
      }
      if (now - started >= this.config.settleMaxMs) break;
      await sleep(Math.min(50, Math.max(10, this.config.settleMs / 4)), signal);
    }
    return { waitedMs: Date.now() - started, stillRunning: [...this.inflight.values()] };
  }

  /** Navigate the tab, retrying a refused connection until `waitReadyMs` is spent. */
  async navigate(
    url: string,
    waitReadyMs: number,
    viewport: { width: number; height: number; mobile: boolean },
    signal?: AbortSignal,
  ): Promise<{ status?: number; loadSeen: boolean; retries: number }> {
    await this.page.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.mobile ? 2 : 1,
      mobile: viewport.mobile,
    });
    const deadline = Date.now() + waitReadyMs;
    let retries = 0;
    for (;;) {
      checkAbort(signal);
      this.documentStatus = undefined;
      const load = waitForEvent(this.page, "Page.loadEventFired", 30_000);
      const result = await this.page.send<{ errorText?: string; loaderId?: string }>("Page.navigate", { url }, 35_000);
      if (result.errorText) {
        if (RETRYABLE_NAVIGATION.test(result.errorText) && Date.now() < deadline) {
          retries += 1;
          await sleep(500, signal);
          continue;
        }
        throw new ToolArgumentError(
          "NAVIGATION_FAILED",
          `${redactUrl(url)} did not load: ${result.errorText}` +
            (/ERR_NAME_NOT_RESOLVED|ERR_BLOCKED_BY_CLIENT/u.test(result.errorText)
              ? " (the host maps names outside browser.allowedOrigins to nothing)"
              : RETRYABLE_NAVIGATION.test(result.errorText)
                ? `; nothing answers there yet${waitReadyMs > 0 ? ` after ${waitReadyMs} ms` : ""}: start the application, or raise wait_ready_ms`
                : ""),
        );
      }
      const loadSeen = result.loaderId === undefined ? true : (await load) !== undefined;
      await this.settle(signal);
      await this.refreshInfo();
      return { ...(this.documentStatus === undefined ? {} : { status: this.documentStatus }), loadSeen, retries };
    }
  }

  /** The text of a snapshot (browser_snapshot), within `maxChars`. */
  async snapshot(options: { mode: SnapshotMode; scope?: string; filter?: string; maxChars: number }): Promise<string> {
    const view = await this.view(options.mode);
    await this.refreshInfo();
    let scopeNode: PageView["root"] | undefined;
    if (options.scope !== undefined && options.scope.trim() !== "") {
      const meta = this.refs.lookup(options.scope);
      scopeNode = meta === undefined ? undefined : view.all.find((node) => node.backendNodeId === meta.backendNodeId);
      if (scopeNode === undefined) {
        throw new ToolArgumentError("UNKNOWN_REF", `${options.scope} is not on the page now: take a browser_snapshot without scope`);
      }
    }
    this.snapshots += 1;
    return renderSnapshot(view, {
      mode: options.mode,
      maxChars: options.maxChars,
      ...(scopeNode ? { scope: scopeNode } : {}),
      ...(options.filter ? { filter: options.filter } : {}),
      refs: this.refs,
      header: { title: this.title, url: redactUrl(this.url), snapshot: this.snapshots },
    }).text;
  }

  /** Console errors since an index, deduplicated. */
  consoleErrorsSince(index: number): string[] {
    return dedupe(this.consoleEntries.slice(index).filter((entry) => entry.level === "error").map((entry) => entry.text));
  }

  /**
   * Run one action and describe it in three lines or so: what was done, what
   * changed on the page, which requests it caused, the console errors.
   */
  async action(tool: string, signal: AbortSignal | undefined, body: (ctx: ActionContext) => Promise<ActionOutcome>): Promise<ActionReport> {
    const started = Date.now();
    const networkStart = this.network.length;
    const consoleStart = this.consoleEntries.length;
    const blockedStart = this.blocked.length;
    const dialogStart = this.dialogs.length;
    const popupStart = this.popups.length;
    const downloadsBefore = new Set(this.downloads.keys());
    const urlBefore = this.url;
    this.actionNetworkStart = networkStart;
    const before = diffState(await this.view("interactive"));
    let outcome: ActionOutcome;
    try {
      outcome = await body(this.actionContext(signal));
    } catch (error) {
      const code = (error as { code?: string }).code ?? "ERROR";
      const message = error instanceof Error ? error.message : String(error);
      const screenshot = code === "CANCELLED" ? undefined : await this.autoScreenshot(`step-${this.journal.length + 1}-failed`);
      this.journal.add({
        tool,
        ok: false,
        detail: `${code}: ${message}`,
        durationMs: Date.now() - started,
        url: redactUrl(this.url),
        network: this.network.slice(networkStart).map((entry) => formatRequest(entry, this.pageOrigin())),
        consoleErrors: this.consoleErrorsSince(consoleStart),
        ...(screenshot ? { screenshot } : {}),
      });
      throw error;
    }
    const settled = await this.settle(signal);
    await this.refreshInfo();
    const after = diffState(await this.view("interactive"));
    const changes = describeChanges(before, after, this.refs);
    if (this.url !== urlBefore) changes.push(`url ${redactUrl(this.url)}`);
    const origin = this.pageOrigin();
    const requests = this.network
      .slice(networkStart)
      .filter((entry) => TRACKED_TYPES.has(entry.type) || entry.failed !== undefined || (entry.status ?? 0) >= 400);
    const network = requests.map((entry) => formatRequest(entry, origin));
    const errors = this.consoleErrorsSince(consoleStart);
    const lines = [`ok: ${outcome.ok}`, ...(outcome.notes ?? [])];
    lines.push(`changed: ${changes.length === 0 ? "nothing visible" : changes.join("; ")}`);
    lines.push(`network: ${network.length === 0 ? "none" : clipList(network, 6)}`);
    if (settled.stillRunning.length > 0) {
      lines.push(`still running after ${settled.waitedMs} ms: ${clipList(settled.stillRunning.map((entry) => formatRequest(entry, origin)), 3)}`);
    }
    lines.push(`console: ${errors.length === 0 ? "0 errors" : `${errors.length} error${errors.length === 1 ? "" : "s"}: ${clipList(errors, 2)}`}`);
    const dialogs = this.dialogs.slice(dialogStart);
    if (dialogs.length > 0) lines.push(`dialogs accepted: ${dialogs.join("; ")}`);
    const blocked = this.blocked.slice(blockedStart);
    if (blocked.length > 0) lines.push(`blocked (outside the allowed origins): ${clipList(blocked, 3)}`);
    const popups = this.popups.slice(popupStart);
    if (popups.length > 0) lines.push(`popups closed: ${popups.join("; ")}`);
    const downloads = [...this.downloads.values()].filter((entry) => !downloadsBefore.has(entry.guid));
    if (downloads.length > 0) {
      lines.push(`downloads: ${downloads.map((entry) => `${entry.name} (${entry.bytes} bytes, ${entry.state})`).join("; ")}`);
    }
    const target = outcome.target;
    const step = this.journal.add({
      tool,
      ...(target ? { target: `${target.role} "${target.name}"` } : {}),
      ...(target ? (() => {
        const locator = portableLocator(target);
        return locator ? { locator } : {};
      })() : {}),
      ok: true,
      detail: outcome.ok,
      durationMs: Date.now() - started,
      url: redactUrl(this.url),
      network,
      consoleErrors: errors,
      ...(downloads.length > 0 ? { downloads: downloads.map((entry) => entry.name) } : {}),
    });
    return { text: lines.join("\n"), step };
  }

  /** Capture a screenshot into the session folder; returns the workspace path. */
  async screenshot(name: string, options: { ref?: string; fullPage?: boolean } = {}): Promise<{ path: string; absolute: string; bytes: number; width: number; height: number }> {
    let clip: Record<string, number> | undefined;
    if (options.ref !== undefined) {
      const meta = this.refs.lookup(options.ref);
      if (meta === undefined) throw new ToolArgumentError("UNKNOWN_REF", `${options.ref} is not a reference of this session`);
      await this.page.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: meta.backendNodeId }).catch(() => undefined);
      const { quads } = await this.page.send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: meta.backendNodeId });
      const quad = quads?.[0];
      if (!quad) throw new ToolArgumentError("NOT_VISIBLE", `${options.ref} has no box on screen`);
      const metrics = await this.page.send<{ cssVisualViewport?: { pageX?: number; pageY?: number } }>("Page.getLayoutMetrics");
      const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
      const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
      clip = {
        x: Math.min(...xs) + (metrics.cssVisualViewport?.pageX ?? 0),
        y: Math.min(...ys) + (metrics.cssVisualViewport?.pageY ?? 0),
        width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
        height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
        scale: 1,
      };
    }
    const shot = await this.page.send<{ data?: string }>(
      "Page.captureScreenshot",
      { format: "png", captureBeyondViewport: options.fullPage === true, ...(clip ? { clip } : {}) },
      30_000,
    );
    if (typeof shot.data !== "string") throw new ToolArgumentError("SCREENSHOT_FAILED", "the browser returned no image");
    const bytes = Buffer.from(shot.data, "base64");
    const folder = await this.outputFolder(this.url);
    this.screenshots += 1;
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || "screenshot";
    const absolute = join(folder, `${String(this.screenshots).padStart(2, "0")}-${slug}.png`);
    await writeFile(absolute, bytes);
    const width = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
    const height = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;
    const path = this.relative(absolute);
    await this.keepEmbed(path, clip, width, height, options.fullPage === true);
    return { path, absolute, bytes: bytes.byteLength, width, height };
  }

  /**
   * A JPEG copy (quality 70, at most 1,280 px wide) for report.html, kept in
   * memory: the PNG on disk stays the original. Best effort, at most 12.
   */
  private async keepEmbed(path: string, clip: Record<string, number> | undefined, width: number, height: number, fullPage: boolean): Promise<void> {
    if (this.embeds.size >= MAX_EMBEDS) return;
    try {
      const area = clip ?? { x: 0, y: 0, width: width || 1366, height: height || 900 };
      const scale = Math.min(1, 1_280 / Math.max(1, area.width ?? 1));
      const shot = await this.page.send<{ data?: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 70, captureBeyondViewport: fullPage, clip: { ...area, scale } },
        30_000,
      );
      if (typeof shot.data === "string") this.embeds.set(path, shot.data);
    } catch {
      // The report lists the PNG path anyway.
    }
  }

  /** Best effort: a failed step keeps a picture of the page as it was. */
  async autoScreenshot(name: string): Promise<string | undefined> {
    try {
      return (await this.screenshot(name)).path;
    } catch {
      return undefined;
    }
  }

  async pageText(): Promise<{ text: string; url: string; title: string }> {
    return (await this.evaluate<{ text: string; url: string; title: string }>(PAGE_TEXT)) ?? { text: "", url: this.url, title: this.title };
  }

  async close(): Promise<void> {
    await this.launched.close();
  }
}

export function dedupe(lines: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts].map(([line, count]) => (count > 1 ? `${line} (×${count})` : line));
}

export function clipList(items: readonly string[], max: number): string {
  return items.length <= max ? items.join("; ") : `${items.slice(0, max).join("; ")}; +${items.length - max} more`;
}

export class BrowserSessionManager {
  private session: BrowserSession | undefined;
  private opening: Promise<BrowserSession> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private secretsLoaded: Promise<SecretStore> | undefined;
  /** Why the last session ended, told once to the next call. */
  private endedNotice: string | undefined;
  readonly guard: OriginGuard;

  constructor(readonly options: BrowserSessionOptions) {
    this.guard = new OriginGuard(options.config.allowedOrigins);
  }

  get config(): BrowserConfig {
    return this.options.config;
  }

  get workspaceRoot(): string {
    return this.options.workspaceRoot;
  }

  /** The open session, if any. */
  get active(): BrowserSession | undefined {
    return this.session;
  }

  secrets(): Promise<SecretStore> {
    this.secretsLoaded ??=
      this.options.secrets !== undefined
        ? Promise.resolve(this.options.secrets)
        : SecretStore.load({ ...(this.config.secretsFile ? { secretsFile: this.config.secretsFile } : {}) }).catch((error) => {
            this.secretsLoaded = undefined;
            throw error;
          });
    return this.secretsLoaded;
  }

  /** Take (and clear) the notice about a session that ended on its own. */
  takeEndedNotice(): string | undefined {
    const notice = this.endedNotice;
    this.endedNotice = undefined;
    return notice;
  }

  /** Reset the idle clock; called by every browser tool. */
  touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.session === undefined) return;
    this.idleTimer = setTimeout(() => {
      this.endedNotice = `the browser was closed after ${Math.round(this.config.idleCloseMs / 60_000)} minutes without a browser call`;
      void this.closeAll();
    }, this.config.idleCloseMs);
    this.idleTimer.unref?.();
  }

  /** The session, launching the browser on first use. */
  async ensure(): Promise<BrowserSession> {
    if (this.session && !this.session.launched.exited) return this.session;
    if (this.session?.launched.exited) {
      this.endedNotice = "the browser process had exited; a new one was started";
      this.session = undefined;
    }
    this.opening ??= (async () => {
      const found = (this.options.locate ?? (() => findBrowser({ ...(this.config.executable ? { executable: this.config.executable } : {}) })))();
      const launched = await (this.options.launch ?? launchBrowser)({
        executable: found.path,
        headless: this.config.headless,
        guard: this.guard,
      });
      try {
        const session = await BrowserSession.start(launched, this.guard, this.options);
        const secrets = await this.secrets().catch(() => SecretStore.empty());
        session.mask = (text) => secrets.mask(text);
        this.session = session;
        return session;
      } catch (error) {
        await launched.close().catch(() => undefined);
        throw error;
      }
    })().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  /** Close the session (browser_close, /new, idle). The manager can open another. */
  async close(): Promise<{ durationMs: number; steps: number } | undefined> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const opening = this.opening;
    if (opening) await opening.catch(() => undefined);
    const session = this.session;
    this.session = undefined;
    if (session === undefined) return undefined;
    await session.close().catch(() => undefined);
    return { durationMs: Date.now() - session.startedAt, steps: session.journal.length };
  }

  /** End of chat, host shutdown: close whatever is open. */
  async closeAll(): Promise<void> {
    await this.close();
  }
}
