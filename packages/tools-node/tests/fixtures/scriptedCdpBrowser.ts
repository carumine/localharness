/**
 * A scripted browser on the far end of the CDP pipe, as scriptedMcpServer.ts is
 * for MCP: it answers the commands the browser tools send with a small page
 * model (an accessibility tree with boxes, values and click handlers) and emits
 * the events a real Chrome would (network, console, navigation, file chooser).
 *
 * It does not execute page JavaScript: the page-side functions are recognized
 * by their `/*lh:<name>*\/` marker (see src/browser/pageScripts.ts).
 */

import { PassThrough } from "node:stream";
import { CdpConnection } from "../../src/browser/cdp/pipe.js";
import type { LaunchedBrowser, LaunchOptions } from "../../src/browser/cdp/launch.js";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FakeNode {
  id: number;
  role: string;
  name?: string;
  tag?: string;
  type?: string;
  value?: string;
  props?: Record<string, unknown>;
  children?: FakeNode[];
  box?: Box;
  /** Not in the accessibility tree (a hidden input). */
  axHidden?: boolean;
  /** Matched by the DOM supplement selectors. */
  supplement?: "file" | "password" | "clickable";
  label?: string;
  /** Native select options. */
  options?: string[];
  selected?: string[];
  files?: string[];
  multiple?: boolean;
  /** Something lies on top of this node until the given epoch ms. */
  coveredUntil?: number;
  /**
   * Something lies on top of this node for this many ms from the first hit test
   * that lands on it: relative to the click, so a slow runner that spends time
   * on earlier tests does not find the cover already gone.
   */
  coveredForMs?: number;
  coverDescription?: string;
  /** A click on this button opens the file chooser of that input. */
  opensChooserFor?: number;
  onClick?: (browser: ScriptedCdpBrowser) => void;
  onEnter?: (browser: ScriptedCdpBrowser) => void;
  /** The element was removed from the document. */
  detached?: boolean;
  /** Visually hidden (1x1, clipped): a click must go to this container node instead. */
  visibleContainer?: number;
  /** A file input whose page handler takes the files on change and empties it (PrimeNG FileUpload). */
  resetsOnChange?: boolean;
}

export interface FakePage {
  title: string;
  status?: number;
  root: FakeNode;
  /** Visible text for browser_wait; default: every name in the tree. */
  text?: () => string;
  /** Sub-resources requested while loading. */
  requests?: Array<{ method?: string; url: string; status?: number; type?: string }>;
  onLoad?: (browser: ScriptedCdpBrowser) => void;
}

const SESSION = "S1";
// A 1x1 PNG with a declared size of 1366x900 in its header (enough for the tools).
function fakePng(width = 1366, height = 900): string {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width, 0);
  size.writeUInt32BE(height, 4);
  return Buffer.concat([header, size, Buffer.alloc(40, 1)]).toString("base64");
}

export class ScriptedCdpBrowser {
  readonly routes = new Map<string, () => FakePage>();
  /** Navigations to these URLs are refused this many more times (server starting). */
  readonly refuse = new Map<string, number>();
  readonly commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  readonly blockedSeen: string[] = [];
  launches = 0;
  closed = 0;
  page: FakePage = { title: "", root: { id: 1, role: "RootWebArea", children: [] } };
  url = "about:blank";
  focused: number | undefined;
  /** How far the page is scrolled: DOM.getNodeForLocation takes document coordinates, like Chrome. */
  scroll = { x: 0, y: 0 };
  private readonly changeWatchers = new Map<number, Array<(files: string[]) => void>>();
  private selectedAll = new Set<number>();
  private interceptChooser = false;
  private nextRequest = 1;
  private readonly pendingFetch = new Map<string, (allowed: boolean) => void>();
  private output: PassThrough | undefined;
  private exited = false;

  route(url: string, page: () => FakePage): this {
    this.routes.set(url, page);
    return this;
  }

  /** The launch seam of BrowserSessionManager. */
  launch = async (_options: LaunchOptions): Promise<LaunchedBrowser> => {
    this.launches += 1;
    this.exited = false;
    const input = new PassThrough();
    const output = new PassThrough();
    this.output = output;
    let pending = "";
    input.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      let end = pending.indexOf("\0");
      while (end !== -1) {
        const message = JSON.parse(pending.slice(0, end)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        pending = pending.slice(end + 1);
        end = pending.indexOf("\0");
        void this.handle(message);
      }
    });
    const cdp = new CdpConnection({ input, output });
    const self = this;
    return {
      cdp,
      product: "HeadlessChrome/131.0.0.0",
      major: 131,
      profileDir: "/fake/profile",
      pid: undefined,
      get exited() {
        return self.exited;
      },
      close: async () => {
        if (!self.exited) self.closed += 1;
        self.exited = true;
        cdp.close("closed");
      },
    };
  };

  /** Simulate the browser process dying. */
  crash(): void {
    this.exited = true;
    this.output?.end();
  }

  emit(method: string, params: Record<string, unknown>, sessionId: string | undefined = SESSION): void {
    if (this.exited) return;
    this.output?.write(`${JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  }

  /** A request from the page: through the Fetch guard, then the network lifecycle. */
  async request(method: string, url: string, options: { status?: number; delayMs?: number; type?: string } = {}): Promise<void> {
    const id = `r${this.nextRequest++}`;
    const allowed = await new Promise<boolean>((resolve) => {
      this.pendingFetch.set(`f-${id}`, resolve);
      this.emit("Fetch.requestPaused", { requestId: `f-${id}`, request: { url, method }, resourceType: options.type ?? "XHR" });
    });
    this.emit("Network.requestWillBeSent", { requestId: id, request: { url, method }, type: options.type ?? "XHR" });
    if (!allowed) {
      this.blockedSeen.push(url);
      this.emit("Network.loadingFailed", { requestId: id, errorText: "net::ERR_BLOCKED_BY_CLIENT", blockedReason: "inspector" });
      return;
    }
    const finish = () => {
      this.emit("Network.responseReceived", { requestId: id, type: options.type ?? "XHR", response: { url, status: options.status ?? 200 } });
      this.emit("Network.loadingFinished", { requestId: id });
    };
    if (options.delayMs) setTimeout(finish, options.delayMs);
    else finish();
  }

  consoleError(text: string): void {
    this.emit("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: text }] });
  }

  find(id: number, node: FakeNode = this.page.root): FakeNode | undefined {
    if (node.id === id) return node.detached ? undefined : node;
    for (const child of node.children ?? []) {
      const found = this.find(id, child);
      if (found) return found;
    }
    return undefined;
  }

  private contains(ancestor: FakeNode, id: number): boolean {
    if (ancestor.id === id) return true;
    return (ancestor.children ?? []).some((child) => this.contains(child, id));
  }

  private all(node: FakeNode = this.page.root, out: FakeNode[] = []): FakeNode[] {
    if (node.detached) return out;
    out.push(node);
    for (const child of node.children ?? []) this.all(child, out);
    return out;
  }

  private nodeAt(x: number, y: number): FakeNode | undefined {
    const inside = (box: Box | undefined) => box !== undefined && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
    let hit: FakeNode | undefined;
    for (const node of this.all()) if (inside(node.box)) hit = node;
    return hit;
  }

  private textOf(): string {
    if (this.page.text) return this.page.text();
    return this.all().map((node) => node.name ?? "").join("\n");
  }

  private axNodes(): Array<Record<string, unknown>> {
    const nodes: Array<Record<string, unknown>> = [];
    const walk = (node: FakeNode, parentId: string | undefined) => {
      if (node.detached) return;
      const visibleChildren = (node.children ?? []).filter((child) => !child.axHidden && !child.detached);
      nodes.push({
        nodeId: `ax${node.id}`,
        ...(parentId ? { parentId } : {}),
        role: { value: node.role },
        name: { value: node.name ?? "" },
        ...(node.value !== undefined ? { value: { value: node.type === "password" ? "•".repeat(node.value.length) : node.value } } : {}),
        properties: Object.entries({ ...node.props, ...(this.focused === node.id ? { focused: true } : {}) }).map(([name, value]) => ({ name, value: { value } })),
        childIds: visibleChildren.map((child) => `ax${child.id}`),
        backendDOMNodeId: node.id,
      });
      for (const child of visibleChildren) walk(child, `ax${node.id}`);
    };
    walk(this.page.root, undefined);
    return nodes;
  }

  private marker(source: unknown): string | undefined {
    return typeof source === "string" ? /\/\*lh:(\w+)\*\//u.exec(source)?.[1] : undefined;
  }

  private nodeOf(objectId: unknown): FakeNode | undefined {
    const match = typeof objectId === "string" ? /^node:(\d+)$/u.exec(objectId) : null;
    return match ? this.find(Number(match[1])) : undefined;
  }

  private supplementNodes(): FakeNode[] {
    return this.all().filter((node) => node.supplement !== undefined);
  }

  private async handle(message: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }): Promise<void> {
    const params = message.params ?? {};
    this.commands.push({ method: message.method, params, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
    const reply = (result: Record<string, unknown>) => {
      if (this.exited && message.method !== "Browser.close") return;
      this.output?.write(`${JSON.stringify({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) })}\0`);
    };
    const fail = (text: string) => {
      this.output?.write(`${JSON.stringify({ id: message.id, error: { code: -32000, message: text } })}\0`);
    };
    try {
      const result = await this.answer(message.method, params);
      if (result instanceof Error) fail(result.message);
      else reply(result);
    } catch (error) {
      fail(String(error));
    }
  }

  private async answer(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | Error> {
    switch (method) {
      case "Browser.getVersion":
        return { product: "HeadlessChrome/131.0.0.0" };
      case "Target.getTargets":
        return { targetInfos: [{ targetId: "T1", type: "page", url: "about:blank" }] };
      case "Target.attachToTarget":
        return { sessionId: SESSION };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "F1", url: this.url } } };
      case "Fetch.continueRequest":
      case "Fetch.failRequest": {
        const resolve = this.pendingFetch.get(String(params.requestId));
        this.pendingFetch.delete(String(params.requestId));
        resolve?.(method === "Fetch.continueRequest");
        return {};
      }
      case "Page.setInterceptFileChooserDialog":
        this.interceptChooser = params.enabled === true;
        return {};
      case "Page.navigate":
        return this.navigate(String(params.url));
      case "Accessibility.getFullAXTree":
        return { nodes: this.axNodes() };
      case "Runtime.evaluate":
        return this.evaluate(params);
      case "Runtime.callFunctionOn":
        return this.callFunction(params);
      case "Runtime.getProperties":
        return {
          result: this.supplementNodes().map((node, index) => ({ name: String(index), value: { objectId: `node:${node.id}` } })),
        };
      case "DOM.describeNode": {
        const node = this.nodeOf(params.objectId);
        return node ? { node: { backendNodeId: node.id } } : new Error("Could not find node with given id");
      }
      case "DOM.resolveNode": {
        const node = this.find(Number(params.backendNodeId));
        return node ? { object: { objectId: `node:${node.id}`, subtype: "node" } } : new Error("No node with given id found");
      }
      case "DOM.getContentQuads": {
        const node = this.find(Number(params.backendNodeId));
        const box = node?.box;
        if (!box) return new Error("Could not compute content quads.");
        return { quads: [[box.x, box.y, box.x + box.width, box.y, box.x + box.width, box.y + box.height, box.x, box.y + box.height]] };
      }
      case "DOM.getNodeForLocation": {
        const x = Number(params.x) - this.scroll.x;
        const y = Number(params.y) - this.scroll.y;
        const inside = (node: FakeNode) =>
          node.box !== undefined && x >= node.box.x && x <= node.box.x + node.box.width && y >= node.box.y && y <= node.box.y + node.box.height;
        for (const node of this.all()) {
          if (node.coveredForMs !== undefined && node.coveredUntil === undefined && inside(node)) node.coveredUntil = Date.now() + node.coveredForMs;
        }
        const covered = this.all().find((node) => node.coveredUntil !== undefined && node.coveredUntil > Date.now() && inside(node));
        if (covered) return { backendNodeId: 9999 };
        const hit = this.nodeAt(x, y);
        return hit ? { backendNodeId: hit.id } : new Error("No node found at given location");
      }
      case "DOM.focus":
        this.focused = Number(params.backendNodeId);
        return {};
      case "Input.insertText": {
        const node = this.focused === undefined ? undefined : this.find(this.focused);
        if (node) {
          node.value = this.selectedAll.has(node.id) ? String(params.text) : `${node.value ?? ""}${String(params.text)}`;
          this.selectedAll.delete(node.id);
        }
        return {};
      }
      case "Input.dispatchKeyEvent":
        return this.key(params);
      case "Input.dispatchMouseEvent":
        if (params.type === "mouseReleased") this.click(Number(params.x), Number(params.y));
        return {};
      case "DOM.setFileInputFiles": {
        const node = this.find(Number(params.backendNodeId));
        if (!node) return new Error("No node");
        node.files = (params.files as string[]).map((file) => file.split(/[\\/]/u).pop() ?? file);
        for (const watcher of this.changeWatchers.get(node.id) ?? []) watcher(node.files);
        this.changeWatchers.delete(node.id);
        if (node.resetsOnChange) node.files = [];
        return {};
      }
      case "Page.captureScreenshot":
        return { data: fakePng() };
      case "Page.getLayoutMetrics":
        return {
          cssLayoutViewport: { pageX: this.scroll.x, pageY: this.scroll.y },
          cssVisualViewport: { pageX: this.scroll.x, pageY: this.scroll.y },
        };
      case "Browser.close":
        setImmediate(() => this.crash());
        return {};
      default:
        return {};
    }
  }

  private async navigate(url: string): Promise<Record<string, unknown>> {
    const refusals = this.refuse.get(url) ?? 0;
    if (refusals > 0) {
      this.refuse.set(url, refusals - 1);
      return { frameId: "F1", errorText: "net::ERR_CONNECTION_REFUSED" };
    }
    const make = this.routes.get(url);
    if (!make) return { frameId: "F1", errorText: "net::ERR_NAME_NOT_RESOLVED" };
    this.page = make();
    this.url = url;
    this.focused = undefined;
    setImmediate(() => {
      void (async () => {
        this.emit("Network.requestWillBeSent", { requestId: "doc", request: { url, method: "GET" }, type: "Document", frameId: "F1" });
        this.emit("Network.responseReceived", { requestId: "doc", type: "Document", frameId: "F1", response: { url, status: this.page.status ?? 200 } });
        this.emit("Network.loadingFinished", { requestId: "doc" });
        this.emit("Page.frameNavigated", { frame: { id: "F1", url } });
        for (const request of this.page.requests ?? []) {
          await this.request(request.method ?? "GET", request.url, {
            ...(request.status === undefined ? {} : { status: request.status }),
            ...(request.type === undefined ? {} : { type: request.type }),
          });
        }
        this.page.onLoad?.(this);
        this.emit("Page.loadEventFired", { timestamp: 1 });
      })();
    });
    return { frameId: "F1", loaderId: "L1" };
  }

  private evaluate(params: Record<string, unknown>): Record<string, unknown> {
    const expression = String(params.expression ?? "");
    const name = this.marker(expression);
    if (name === "supplement") return { result: { type: "object", objectId: "supp-arr" } };
    if (name === "pageText") return { result: { value: { text: this.textOf(), url: this.url, title: this.page.title } } };
    if (name === "pageInfo") return { result: { value: { url: this.url, title: this.page.title } } };
    const query = /^document\.querySelector\((.*)\)$/u.exec(expression);
    if (query) {
      const selector = JSON.parse(query[1]!) as string;
      const id = /^#n(\d+)$/u.exec(selector)?.[1];
      const node = id ? this.find(Number(id)) : undefined;
      return node ? { result: { type: "object", subtype: "node", objectId: `node:${node.id}` } } : { result: { type: "object", subtype: "null" } };
    }
    return { result: { value: undefined } };
  }

  private callFunction(params: Record<string, unknown>): Record<string, unknown> | Error | Promise<Record<string, unknown>> {
    const name = this.marker(params.functionDeclaration);
    const args = (params.arguments as Array<{ value?: unknown; objectId?: string }> | undefined) ?? [];
    if (params.objectId === "supp-arr" && name === "supplementInfo") {
      return {
        result: {
          value: this.supplementNodes().map((node) => ({
            kind: node.supplement,
            name: node.label ?? node.name ?? "",
            inModal: false,
            required: false,
            disabled: false,
            multiple: !!node.multiple,
          })),
        },
      };
    }
    const node = this.nodeOf(params.objectId);
    if (!node) return new Error("Cannot find context with specified id");
    switch (name) {
      case "elementInfo":
        return {
          result: {
            value: {
              tag: node.tag ?? "div",
              type: node.type ?? "",
              password: node.type === "password",
              file: node.type === "file",
              select: node.tag === "select",
              multiple: !!node.multiple,
              connected: !node.detached,
              editable: node.tag === "input" || node.tag === "textarea",
            },
          },
        };
      case "visibleContainer":
        return node.visibleContainer === undefined
          ? { result: { type: "object", subtype: "null" } }
          : { result: { type: "object", subtype: "node", objectId: `node:${node.visibleContainer}` } };
      case "filesOnChange":
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ result: { value: null } }), Number(args[0]?.value ?? 1_500));
          const list = this.changeWatchers.get(node.id) ?? [];
          list.push((files) => {
            clearTimeout(timer);
            resolve({ result: { value: { kind: "file", files: files.length, names: files } } });
          });
          this.changeWatchers.set(node.id, list);
        });
      case "selectAll":
        this.selectedAll.add(node.id);
        return { result: { value: true } };
      case "readValue":
        if (node.tag === "select") return { result: { value: { kind: "select", labels: node.selected ?? [] } } };
        if (node.type === "password") return { result: { value: { kind: "password", length: (node.value ?? "").length } } };
        if (node.type === "file") return { result: { value: { kind: "file", files: node.files?.length ?? 0, names: node.files ?? [] } } };
        return { result: { value: { kind: "value", value: node.value ?? "" } } };
      case "selectNative": {
        const labels = (args[0]?.value as string[]) ?? [];
        const missing = labels.filter((label) => !(node.options ?? []).includes(label));
        if (missing.length === 0) node.selected = labels;
        return { result: { value: { missing, available: node.options ?? [] } } };
      }
      case "hitCheck": {
        const hitId = args[0]?.objectId ? Number(/^node:(\d+)$/u.exec(args[0].objectId)?.[1]) : undefined;
        if (hitId !== undefined && this.contains(node, hitId)) return { result: { value: { ok: true } } };
        return { result: { value: { ok: false, cover: node.coverDescription ?? "div.p-dialog-mask" } } };
      }
      default:
        return { result: { value: undefined } };
    }
  }

  private key(params: Record<string, unknown>): Record<string, unknown> {
    const node = this.focused === undefined ? undefined : this.find(this.focused);
    if (params.type === "keyUp" || !node) return {};
    const key = String(params.key ?? "");
    if (key === "Enter") {
      node.onEnter?.(this);
      return {};
    }
    if (key === "Delete" || key === "Backspace") {
      if (this.selectedAll.has(node.id)) node.value = "";
      this.selectedAll.delete(node.id);
      return {};
    }
    if (typeof params.text === "string" && params.text.length === 1 && params.type === "keyDown") {
      node.value = this.selectedAll.has(node.id) ? params.text : `${node.value ?? ""}${params.text}`;
      this.selectedAll.delete(node.id);
    }
    return {};
  }

  private click(x: number, y: number): void {
    const hit = this.nodeAt(x, y);
    if (!hit) return;
    if (this.interceptChooser && hit.opensChooserFor !== undefined) {
      this.emit("Page.fileChooserOpened", { frameId: "F1", mode: "selectSingle", backendNodeId: hit.opensChooserFor });
      return;
    }
    // Bubble to the nearest ancestor with a handler.
    const path: FakeNode[] = [];
    const walk = (node: FakeNode): boolean => {
      path.push(node);
      if (node.id === hit.id) return true;
      for (const child of node.children ?? []) if (walk(child)) return true;
      path.pop();
      return false;
    };
    walk(this.page.root);
    for (const node of path.reverse()) {
      if (node.onClick) {
        node.onClick(this);
        return;
      }
    }
  }
}

/** Build a node with a box; ids are explicit so tests can name them. */
export function el(id: number, role: string, name: string, extra: Partial<FakeNode> = {}): FakeNode {
  return { id, role, name, box: { x: 10, y: id * 30, width: 100, height: 24 }, ...extra };
}
