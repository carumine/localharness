/**
 * Minimal in-process stand-in for the `vscode` module, aliased in by
 * vitest.config.ts. It reproduces ONLY the surface VsCodeLspBridge touches,
 * with the same runtime semantics the bridge relies on (instanceof checks,
 * numeric enums with reverse mappings, thenable commands).
 *
 * Tests drive it through `mock` and `debugMock`: reassign their members per
 * test. The alias makes this file and the `vscode` import the same module
 * instance.
 */

export class Position {
  constructor(
    public readonly line: number,
    public readonly character: number,
  ) {}
}

export class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position,
  ) {}
}

export interface UriLike {
  scheme: string;
  fsPath: string;
  toString(): string;
}

export const Uri = {
  file(fsPath: string): UriLike {
    return {
      scheme: "file",
      fsPath,
      toString: () => `file://${fsPath.replaceAll("\\", "/")}`,
    };
  },
  parse(value: string, scheme = "untitled"): UriLike {
    return { scheme, fsPath: value, toString: () => value };
  },
  joinPath(base: UriLike, ...segments: string[]): UriLike {
    return Uri.file([base.fsPath.replace(/[\\/]$/, ""), ...segments].join("/"));
  },
};

export class Location {
  public readonly range: Range;
  constructor(
    public readonly uri: UriLike,
    rangeOrPosition: Range | Position,
  ) {
    // The real API accepts a bare Position and exposes an empty Range at it.
    this.range =
      rangeOrPosition instanceof Range
        ? rangeOrPosition
        : new Range(rangeOrPosition, rangeOrPosition);
  }
}

export class Breakpoint {}

export class SourceBreakpoint extends Breakpoint {
  constructor(public readonly location: Location) {
    super();
  }
}

export class MarkdownString {
  constructor(public readonly value: string) {}
}

export class SymbolInformation {
  constructor(
    public readonly name: string,
    public readonly kind: number,
    public readonly containerName: string,
    public readonly location: Location,
  ) {}
}

export class DocumentSymbol {
  public children: DocumentSymbol[] = [];
  constructor(
    public readonly name: string,
    public readonly detail: string,
    public readonly kind: number,
    public readonly range: Range,
    public readonly selectionRange: Range,
  ) {}
}

/** Numeric enum with the reverse mapping TypeScript enums generate. */
export const SymbolKind: Record<string | number, string | number> = {
  Class: 4,
  Method: 5,
  Function: 11,
  Variable: 12,
  4: "Class",
  5: "Method",
  11: "Function",
  12: "Variable",
};

export const DiagnosticSeverity = {
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
} as const;

export interface FakeTextDocument {
  uri: UriLike;
  languageId: string;
  version: number;
  isDirty: boolean;
  lineCount: number;
  lineAt(line: number): { text: string };
  getText(): string;
}

export function fakeDocument(
  uri: UriLike,
  version = 1,
  text = " ".repeat(200),
): FakeTextDocument {
  const lines = text.split(/\r?\n/);
  return {
    uri,
    languageId: "typescript",
    version,
    isDirty: false,
    lineCount: Math.max(lines.length, 1_000),
    lineAt: (line) => ({ text: lines[line] ?? " ".repeat(200) }),
    getText: () => text,
  };
}

/**
 * User settings of the `localharness` section, as `getConfiguration` returns
 * them: a key absent here reads as its default and as "not written".
 */
export const settingsMock: { values: Record<string, unknown> } = { values: {} };

/** Per-test control points. Reassign members; reset() restores defaults. */
export const mock = {
  executeCommand: (async () => undefined) as (
    command: string,
    ...args: unknown[]
  ) => Promise<unknown>,
  openTextDocument: (async (uri: UriLike) =>
    fakeDocument(uri)) as (uri: UriLike) => Promise<FakeTextDocument>,
  getDiagnostics: ((): unknown[] => []) as (uri: UriLike) => unknown[],
};

export function resetMock(): void {
  mock.executeCommand = async () => undefined;
  mock.openTextDocument = async (uri) => fakeDocument(uri);
  mock.getDiagnostics = () => [];
}

/** Commands the extension registered, by id. */
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();

export const commands = {
  registerCommand(
    command: string,
    handler: (...args: unknown[]) => unknown,
  ): { dispose(): void } {
    registeredCommands.set(command, handler);
    return {
      dispose() {
        registeredCommands.delete(command);
      },
    };
  },
  executeCommand: <T>(command: string, ...args: unknown[]): Promise<T> => {
    const handler = registeredCommands.get(command);
    if (handler) return Promise.resolve(handler(...args)) as Promise<T>;
    return mock.executeCommand(command, ...args) as Promise<T>;
  },
  getCommands: (): Promise<string[]> => Promise.resolve([...registeredCommands.keys()]),
};

/** Forget every contributed command; a new activation registers its own. */
export function resetCommandRegistry(): void {
  registeredCommands.clear();
}

export const workspace = {
  openTextDocument: (uri: UriLike): Promise<FakeTextDocument> =>
    mock.openTextDocument(uri),
  get workspaceFolders(): unknown[] {
    return debugMock.workspaceFolders;
  },
  /** Documents the editor currently holds open; empty unless a test says so. */
  get textDocuments(): FakeTextDocument[] {
    return windowMock.textDocuments;
  },
  getConfiguration(section: string, _scope?: unknown): {
    get<T>(key: string, fallback?: T): T | undefined;
    inspect<T>(key: string): { globalValue?: T } | undefined;
  } {
    const written = (key: string): unknown =>
      section === "localharness" ? settingsMock.values[key] : undefined;
    return {
      get<T>(key: string, fallback?: T): T | undefined {
        if (key === "configurations") return debugMock.launchConfigurations as T;
        const value = written(key);
        return value === undefined ? fallback : (value as T);
      },
      inspect<T>(key: string): { globalValue?: T } | undefined {
        const value = written(key);
        return value === undefined ? {} : { globalValue: value as T };
      },
    };
  },
  /** No setting changes under test: `localharness.remote.url` stays empty. */
  onDidChangeConfiguration(_listener: (event: unknown) => void): { dispose(): void } {
    return { dispose() {} };
  },
  /** The remote diff scheme registers at activation; nothing reads it under test. */
  registerTextDocumentContentProvider(_scheme: string, _provider: unknown): { dispose(): void } {
    return { dispose() {} };
  },
};

const diagnosticListeners: Array<(event: { uris: UriLike[] }) => void> = [];

/** Publish for these files, as a language provider would. */
export function fireDiagnostics(uris: UriLike[]): void {
  for (const listener of [...diagnosticListeners]) listener({ uris });
}

export const languages = {
  getDiagnostics: (uri: UriLike): unknown[] => mock.getDiagnostics(uri),
  onDidChangeDiagnostics(
    listener: (event: { uris: UriLike[] }) => void,
  ): { dispose(): void } {
    diagnosticListeners.push(listener);
    return {
      dispose() {
        const index = diagnosticListeners.indexOf(listener);
        if (index >= 0) diagnosticListeners.splice(index, 1);
      },
    };
  },
};

/** One notification or modal the host raised, as the user would have seen it. */
export interface StubNotification {
  level: "info" | "warning" | "error";
  message: string;
  detail?: string;
  modal: boolean;
  items: string[];
}

export const windowMock = {
  activeTextEditor: undefined as { document: FakeTextDocument } | undefined,
  /** Everything the host told the user, in order. */
  notifications: [] as StubNotification[],
  /**
   * How a modal is answered. The default is dismissal — `undefined` — because
   * a dialog nobody answered is never consent, and a stub that silently
   * accepted would make the safest path the untested one.
   */
  answer: ((_notification: StubNotification) => undefined as string | undefined) as (
    notification: StubNotification,
  ) => string | undefined,
  /** Result of the next showQuickPick; undefined means the user cancelled. */
  quickPick: undefined as unknown,
  /** Result of the next showOpenDialog. */
  openDialog: undefined as unknown,
  /** Result of the next showSaveDialog; undefined means the user cancelled. */
  saveDialog: undefined as unknown,
  statusBar: [] as string[],
  clipboard: [] as string[],
  /** What `workspace.textDocuments` reports as open. */
  textDocuments: [] as FakeTextDocument[],
  /** Webview view providers contributed by activation, by view id. */
  webviewProviders: new Map<string, { resolveWebviewView(view: unknown): void }>(),
  outputChannels: [] as Array<{ name: string; lines: string[] }>,
  /** Editor webview panels created by the extension, in order. */
  webviewPanels: [] as StubWebviewPanel[],
  /** `window.state.focused`; `setWindowFocused` changes it and tells the listeners. */
  focused: true,
  windowStateListeners: [] as Array<(state: { focused: boolean }) => void>,
  /** Documents opened in a tab with `showTextDocument`, in order. */
  shownDocuments: [] as unknown[],
};

/** Give or take the window's focus, as the editor reports it. */
export function setWindowFocused(focused: boolean): void {
  windowMock.focused = focused;
  for (const listener of [...windowMock.windowStateListeners]) listener({ focused });
}

/** The slice of WebviewPanel the extension drives. */
export interface StubWebviewPanel {
  viewType: string;
  title: string;
  webview: { html: string; options: { enableScripts?: boolean; enableCommandUris?: boolean; localResourceRoots?: unknown[] } };
  onDidDispose(listener: () => void): { dispose(): void };
  reveal(column?: number, preserveFocus?: boolean): void;
  dispose(): void;
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 } as const;

export function resetWindowStub(): void {
  windowMock.activeTextEditor = undefined;
  windowMock.notifications = [];
  windowMock.answer = () => undefined;
  windowMock.quickPick = undefined;
  windowMock.openDialog = undefined;
  windowMock.saveDialog = undefined;
  windowMock.statusBar = [];
  windowMock.clipboard = [];
  windowMock.textDocuments = [];
  windowMock.webviewProviders = new Map();
  windowMock.outputChannels = [];
  windowMock.webviewPanels = [];
  windowMock.focused = true;
  windowMock.windowStateListeners = [];
  windowMock.shownDocuments = [];
}

/** Record one notification and return the scripted answer. */
function notify(
  level: StubNotification["level"],
  message: string,
  rest: unknown[],
): Promise<string | undefined> {
  const first = rest[0];
  const options =
    typeof first === "object" && first !== null
      ? (first as { modal?: boolean; detail?: string })
      : undefined;
  const items = (options === undefined ? rest : rest.slice(1)).filter(
    (item): item is string => typeof item === "string",
  );
  const notification: StubNotification = {
    level,
    message,
    modal: options?.modal === true,
    items,
    ...(options?.detail === undefined ? {} : { detail: options.detail }),
  };
  windowMock.notifications.push(notification);
  return Promise.resolve(windowMock.answer(notification));
}

export const window = {
  get activeTextEditor(): { document: FakeTextDocument } | undefined {
    return windowMock.activeTextEditor;
  },
  get state(): { focused: boolean } {
    return { focused: windowMock.focused };
  },
  onDidChangeWindowState(listener: (state: { focused: boolean }) => void): { dispose(): void } {
    windowMock.windowStateListeners.push(listener);
    return {
      dispose() {
        windowMock.windowStateListeners = windowMock.windowStateListeners.filter((l) => l !== listener);
      },
    };
  },
  showInformationMessage: (message: string, ...rest: unknown[]) =>
    notify("info", message, rest),
  showWarningMessage: (message: string, ...rest: unknown[]) =>
    notify("warning", message, rest),
  /** Opening a document in a tab: recorded, nothing to render. */
  showTextDocument: async (document: unknown, _options?: unknown): Promise<unknown> => {
    windowMock.shownDocuments.push(document);
    return { document };
  },
  showErrorMessage: (message: string, ...rest: unknown[]) =>
    notify("error", message, rest),
  showQuickPick: (_items: unknown, _options?: unknown): Promise<unknown> =>
    Promise.resolve(windowMock.quickPick),
  showOpenDialog: (_options?: unknown): Promise<unknown> =>
    Promise.resolve(windowMock.openDialog),
  showSaveDialog: (_options?: unknown): Promise<unknown> =>
    Promise.resolve(windowMock.saveDialog),
  setStatusBarMessage(text: string, _timeoutMs?: number): { dispose(): void } {
    windowMock.statusBar.push(text);
    return { dispose() {} };
  },
  /**
   * Registering the sidebar provider is how activation hands the view over to
   * the editor. Keeping it here lets a test resolve a webview the way VS Code
   * does — through whatever wrapper activation registered, barriers included.
   */
  registerWebviewViewProvider(
    viewId: string,
    provider: { resolveWebviewView(view: unknown): void },
    _options?: unknown,
  ): { dispose(): void } {
    windowMock.webviewProviders.set(viewId, provider);
    return {
      dispose() {
        windowMock.webviewProviders.delete(viewId);
      },
    };
  },
  createWebviewPanel(
    viewType: string,
    title: string,
    _showOptions: unknown,
    options: StubWebviewPanel["webview"]["options"] = {},
  ): StubWebviewPanel {
    const disposeListeners: Array<() => void> = [];
    const panel: StubWebviewPanel = {
      viewType,
      title,
      webview: { html: "", options },
      onDidDispose(listener) {
        disposeListeners.push(listener);
        return { dispose() {} };
      },
      reveal() {},
      dispose() {
        for (const listener of disposeListeners) listener();
      },
    };
    windowMock.webviewPanels.push(panel);
    return panel;
  },
  createOutputChannel(name: string): {
    name: string;
    lines: string[];
    append(value: string): void;
    appendLine(value: string): void;
    replace(value: string): void;
    clear(): void;
    show(): void;
    hide(): void;
    dispose(): void;
  } {
    const channel = {
      name,
      lines: [] as string[],
      append: (value: string) => void channel.lines.push(value),
      appendLine: (value: string) => void channel.lines.push(value),
      replace: (value: string) => {
        channel.lines.splice(0, channel.lines.length, value);
      },
      clear: () => {
        channel.lines.splice(0, channel.lines.length);
      },
      show: () => {},
      hide: () => {},
      dispose: () => {},
    };
    windowMock.outputChannels.push(channel);
    return channel;
  },
};

/** The editor version the support report records; a stub says so. */
export const version = "1.90.0-stub";

export const env = {
  clipboard: {
    writeText(text: string): Promise<void> {
      windowMock.clipboard.push(text);
      return Promise.resolve();
    },
  },
};

/* ------------------------- vscode.debug surface ------------------------- */

/** The slice of DebugSession the debug tools touch. */
export interface FakeDebugSession {
  id: string;
  name: string;
  parentSession?: FakeDebugSession;
  customRequest(command: string, args?: unknown): Promise<unknown>;
}

interface TrackerFactoryLike {
  createDebugAdapterTracker(
    session: FakeDebugSession,
  ): { onDidSendMessage?(message: unknown): void } | undefined;
}

const trackerFactories: TrackerFactoryLike[] = [];
const startListeners: Array<(session: FakeDebugSession) => void> = [];
const terminateListeners: Array<(session: FakeDebugSession) => void> = [];

/** Per-test control points for the debug namespace. */
export const debugMock = {
  startDebugging: (async () => true) as (
    folder: unknown,
    configuration: unknown,
  ) => Promise<boolean>,
  stopDebugging: (async () => undefined) as (
    session?: FakeDebugSession,
  ) => Promise<void>,
  activeSession: undefined as FakeDebugSession | undefined,
  breakpoints: [] as Breakpoint[],
  workspaceFolders: [
    { uri: Uri.file("C:/ws"), name: "ws", index: 0 },
  ] as unknown[],
  launchConfigurations: [] as unknown[],
};

/** Push one adapter message through every registered tracker factory. */
export function deliverDapMessage(
  session: FakeDebugSession,
  message: unknown,
): void {
  for (const factory of trackerFactories) {
    factory.createDebugAdapterTracker(session)?.onDidSendMessage?.(message);
  }
}

/** Fire onDidStartDebugSession listeners. */
export function fireStart(session: FakeDebugSession): void {
  for (const listener of [...startListeners]) listener(session);
}

/** Fire onDidTerminateDebugSession listeners. */
export function fireTerminate(session: FakeDebugSession): void {
  for (const listener of [...terminateListeners]) listener(session);
}

export function resetDebugStub(): void {
  trackerFactories.length = 0;
  startListeners.length = 0;
  terminateListeners.length = 0;
  debugMock.startDebugging = async () => true;
  debugMock.stopDebugging = async () => undefined;
  debugMock.activeSession = undefined;
  debugMock.breakpoints = [];
  debugMock.launchConfigurations = [];
}

export const debug = {
  registerDebugAdapterTrackerFactory(
    _type: string,
    factory: TrackerFactoryLike,
  ): { dispose(): void } {
    trackerFactories.push(factory);
    return {
      dispose() {
        const index = trackerFactories.indexOf(factory);
        if (index >= 0) trackerFactories.splice(index, 1);
      },
    };
  },
  onDidStartDebugSession(
    listener: (session: FakeDebugSession) => void,
  ): { dispose(): void } {
    startListeners.push(listener);
    return {
      dispose() {
        const index = startListeners.indexOf(listener);
        if (index >= 0) startListeners.splice(index, 1);
      },
    };
  },
  onDidTerminateDebugSession(
    listener: (session: FakeDebugSession) => void,
  ): { dispose(): void } {
    terminateListeners.push(listener);
    return {
      dispose() {
        const index = terminateListeners.indexOf(listener);
        if (index >= 0) terminateListeners.splice(index, 1);
      },
    };
  },
  startDebugging: (folder: unknown, configuration: unknown): Promise<boolean> =>
    debugMock.startDebugging(folder, configuration),
  stopDebugging: (session?: FakeDebugSession): Promise<void> =>
    debugMock.stopDebugging(session),
  get activeDebugSession(): FakeDebugSession | undefined {
    return debugMock.activeSession;
  },
  get breakpoints(): Breakpoint[] {
    return debugMock.breakpoints;
  },
  addBreakpoints(breakpoints: readonly Breakpoint[]): void {
    debugMock.breakpoints.push(...breakpoints);
  },
  removeBreakpoints(breakpoints: readonly Breakpoint[]): void {
    debugMock.breakpoints = debugMock.breakpoints.filter(
      (candidate) => !breakpoints.includes(candidate),
    );
  },
};
