/**
 * The Electron shell: a window around the web host, not a second agent.
 *
 * There is no separate desktop implementation of a session. This process starts
 * the same `WebSession` and the same loopback server the `localharness-web`
 * command starts, in-process, and points a `BrowserWindow` at it. The desktop
 * app therefore inherits every guarantee the web host has, and adds exactly
 * two things a browser tab cannot do: native workspace selection, and a
 * lifecycle that shuts the host down before the process exits.
 *
 * The renderer is treated as untrusted, because it renders untrusted content:
 * no Node integration, context isolation on, sandboxed, and confined by
 * navigation handlers to the one origin this process is serving.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  screen,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import {
  EventBroker,
  startWebServer,
  WebSession,
  type WebServerHandle,
} from "@localharness/web";
import { externalLink } from "./window/links.js";
import { parseDesktopOptions } from "./options.js";
import {
  allowPermissionCheck,
  allowPermissionRequest,
  type PermissionQuery,
} from "./window/permissions.js";
import {
  readRecentWorkspace,
  readableDirectory,
  writeRecentWorkspace,
} from "./workspace/recentWorkspace.js";
import {
  MIN_HEIGHT,
  MIN_WIDTH,
  readWindowState,
  writeWindowState,
} from "./window/windowState.js";

const options = parseDesktopOptions(process.argv.slice(1));
let window: BrowserWindow | undefined;
let session: WebSession | undefined;
let server: WebServerHandle | undefined;
let closing = false;
let workspace: string | undefined;
let recentWorkspace: string | undefined;

// One instance only. Two of them would race for the same workspace file and
// leave a user with two windows whose transcripts disagree; a second launch
// raises the window that already exists instead.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

app.on("second-instance", () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

async function chooseWorkspace(): Promise<string | undefined> {
  const dialogOptions = {
    title: "Open a workspace in LocalHarness",
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
    ...(workspace ?? recentWorkspace
      ? { defaultPath: workspace ?? recentWorkspace }
      : {}),
  };
  const result = window
    ? await dialog.showOpenDialog(window, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions);
  return result.canceled ? undefined : result.filePaths[0];
}

/**
 * Tear the current host down, releasing the port and the child runtimes.
 *
 * The module-level handles are cleared BEFORE anything is awaited, so a second
 * call — a quit racing a workspace switch — cannot close the same server twice.
 * `allSettled` because a server that refuses to close must not stop the session
 * from disposing: that is the half holding processes, MCP servers and the
 * unflushed transcript.
 */
async function stopHost(): Promise<void> {
  const activeServer = server;
  const activeSession = session;
  server = undefined;
  session = undefined;
  await Promise.allSettled([
    ...(activeServer ? [activeServer.close()] : []),
    ...(activeSession ? [activeSession.dispose()] : []),
  ]);
}

/** Start one isolated web host and navigate the existing native window to it. */
async function startHost(
  storageRoot: string,
  mode: "chat" | "workspace",
): Promise<void> {
  await stopHost();
  const broker = new EventBroker();
  const nextSession = await WebSession.create(
    {
      workspaceRoot: storageRoot,
      mode,
      ...(options.profile ? { profile: options.profile } : {}),
    },
    (message) => broker.publish(message),
  );
  let nextServer: WebServerHandle | undefined;
  try {
    nextServer = await startWebServer(nextSession, broker, 0);
    session = nextSession;
    server = nextServer;
    nextSession.start(() => broker.clientCount > 0);
    await window?.loadURL(nextServer.origin);
  } catch (error) {
    if (session === nextSession) session = undefined;
    if (server === nextServer) server = undefined;
    await Promise.allSettled([
      nextSession.dispose(),
      ...(nextServer ? [nextServer.close()] : []),
    ]);
    throw error;
  }
}

/** Open a chat with tools confined to private app-owned artifact storage. */
async function openNormalChat(): Promise<void> {
  if (!workspace && session) return;
  // The directory basename becomes the transcript filename suffix the chat
  // store lists by, so it has to be distinctive: a plain "chat" suffix also
  // matches the browser host's "web-chat" transcripts, and the desktop history
  // would list conversations that belong to the other surface.
  const chatRoot = join(app.getPath("userData"), "desktop-chat");
  await mkdir(chatRoot, { recursive: true });
  await startHost(chatRoot, "chat");
  workspace = undefined;
}

/**
 * Point the window at a workspace, replacing whatever was open.
 *
 * The order is deliberate: stop the old host first, so the previous workspace's
 * transcript is flushed and its tool runtimes are closed before a new session
 * touches anything. The port is 0 — each session gets a fresh ephemeral port,
 * which also means the previous origin stops resolving and any stale renderer
 * state cannot reach the new host.
 *
 * The workspace is remembered only after it has been accepted, so a directory
 * that fails to open is not the one restored at next launch.
 */
async function openWorkspace(nextWorkspace: string): Promise<void> {
  if (nextWorkspace === workspace && session) return;
  await startHost(nextWorkspace, "workspace");
  workspace = nextWorkspace;
  recentWorkspace = nextWorkspace;
  await writeRecentWorkspace(
    join(app.getPath("userData"), "workspace.json"),
    workspace,
  ).catch(() => undefined);
}

/**
 * The File → Open Workspace path: choose, then open, reporting failure.
 *
 * A cancelled dialog is not an error and leaves the current session running.
 * A failure is shown in a dialog rather than thrown, because there is no
 * console for a packaged app to print to.
 */
async function selectAndOpenWorkspace(): Promise<boolean> {
  if (session?.busy) {
    await showSwitchBlocked();
    return false;
  }
  const selected = await chooseWorkspace();
  if (!selected) return false;
  try {
    await openWorkspace(selected);
    return true;
  } catch (error) {
    const message = {
      type: "error",
      title: "LocalHarness could not open the workspace",
      message: String(error),
    } as const;
    if (window) await dialog.showMessageBox(window, message);
    else await dialog.showMessageBox(message);
    if (!session) await openNormalChat().catch(() => undefined);
    return false;
  }
}

async function selectNormalChat(): Promise<boolean> {
  if (session?.busy) {
    await showSwitchBlocked();
    return false;
  }
  try {
    await openNormalChat();
    return true;
  } catch (error) {
    if (window) {
      await dialog.showMessageBox(window, {
        type: "error",
        title: "LocalHarness could not open a normal chat",
        message: String(error),
      });
    }
    return false;
  }
}

async function showSwitchBlocked(): Promise<void> {
  if (!window) return;
  await dialog.showMessageBox(window, {
    type: "info",
    title: "A reply is still running",
    message: "Stop the current reply or wait for it to finish before changing mode.",
  });
}

/** Menu words in the system's language: Italian when the OS is, English otherwise. */
function menuLabels(): Record<"file" | "newChat" | "normalChat" | "openWorkspace" | "edit" | "view", string> {
  return app.getLocale().toLowerCase().startsWith("it")
    ? { file: "File", newChat: "Nuova chat", normalChat: "Chat normale", openWorkspace: "Apri workspace…", edit: "Modifica", view: "Visualizza" }
    : { file: "File", newChat: "New Chat", normalChat: "Normal Chat", openWorkspace: "Open Workspace…", edit: "Edit", view: "View" };
}

/**
 * A new chat from the menu, handled in this process.
 *
 * The session lives here, so the menu asks it directly rather than through the
 * page: `newChat()` publishes the bootstrap the page redraws from, which is the
 * same path the page's own button takes, and no channel into the renderer is
 * needed for it.
 */
function newChatFromMenu(): void {
  if (!session || session.busy) return;
  void session.newChat();
}

// Mode and workspace are changed from the native menu, and from there only.
// A renderer-facing IPC bridge for the same two actions was installed here and
// called by nothing: the page these surfaces share is the browser's page, which
// deliberately carries no desktop-only controls. An unused channel out of the
// renderer is not a neutral leftover — it is reachable from whatever that
// window is displaying, and it existed to be invoked by markup that never
// shipped.
function installMenu(): void {
  const labels = menuLabels();
  const template: MenuItemConstructorOptions[] = [
    {
      label: labels.file,
      submenu: [
        {
          label: labels.newChat,
          accelerator: "CmdOrCtrl+N",
          click: () => newChatFromMenu(),
        },
        { type: "separator" },
        {
          label: labels.normalChat,
          click: () => void selectNormalChat(),
        },
        {
          label: labels.openWorkspace,
          accelerator: "CmdOrCtrl+O",
          click: () => void selectAndOpenWorkspace(),
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: labels.edit,
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: labels.view,
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Flatten Electron's two permission detail shapes into one question.
 *
 * A request carries `mediaTypes` and a `requestingUrl`; a check carries a
 * singular `mediaType` and the origin as a separate argument. Normalising here
 * keeps that difference out of the decision, which is then a pure function
 * with its own tests.
 */
function permissionQuery(
  permission: string,
  details: {
    requestingUrl?: string;
    securityOrigin?: string;
    mediaTypes?: string[];
    mediaType?: string;
  },
): PermissionQuery {
  const mediaTypes = details.mediaTypes ?? (details.mediaType ? [details.mediaType] : []);
  const requestingOrigin = details.requestingUrl ?? details.securityOrigin;
  return {
    permission,
    ...(requestingOrigin ? { requestingOrigin } : {}),
    mediaTypes,
  };
}

/**
 * Create the window and resolve which workspace to open.
 *
 * The window's `webPreferences` are the renderer's trust boundary: the page
 * gets no Node, an isolated context, the OS sandbox, and no preload — there is
 * nothing this renderer is allowed to ask the main process for. On top of that,
 * `setWindowOpenHandler` refuses every popup and `will-navigate` refuses every
 * destination that is not the origin this process is currently serving — so a
 * link in model output cannot navigate the app away from its own host.
 *
 * Desktop starts as an ordinary chat. An explicit --workspace still opens that
 * directory for scripted launches; the remembered directory is used only as
 * the native picker's default and never causes a startup prompt.
 */
async function boot(): Promise<void> {
  const windowStatePath = join(app.getPath("userData"), "window-state.json");
  const bounds = await readWindowState(
    windowStatePath,
    screen.getAllDisplays().map((display) => display.workArea),
  );
  window = new BrowserWindow({
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    // The page's own background, so the window does not flash a different
    // colour between opening and the first paint.
    backgroundColor: "#0b0c10",
    title: "LocalHarness",
    icon: join(__dirname, "icon.png"),
    // The menu is one Alt away: a chat window reads better without a bar of
    // words above it that is used a few times a week.
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
    },
  });
  if (bounds.maximized) window.maximize();
  // Remembered on close rather than on every move: the normal bounds survive a
  // maximised session, and one write per window is all this needs.
  window.on("close", () => {
    if (!window || window.isDestroyed()) return;
    const normal = window.getNormalBounds();
    void writeWindowState(windowStatePath, {
      x: normal.x,
      y: normal.y,
      width: normal.width,
      height: normal.height,
      maximized: window.isMaximized(),
    }).catch(() => undefined);
  });
  // A link in an answer opens in the system browser, and nothing opens inside
  // this window: popups are refused, and only the links `externalLink` admits
  // leave the app at all.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = externalLink(url);
    if (target) void shell.openExternal(target);
    return { action: "deny" };
  });
  // Permissions are answered by this process, not by Electron's permissive
  // default. The only thing granted is audio capture on the origin currently
  // being served, which is what the composer's microphone needs; the origin is
  // read at request time because a workspace switch moves the host to a new
  // ephemeral port, and a handler that had captured the old one would keep
  // answering for a server that no longer exists.
  window.webContents.session.setPermissionRequestHandler(
    (_contents, permission, callback, details) => {
      callback(allowPermissionRequest(permissionQuery(permission, details), server?.origin));
    },
  );
  window.webContents.session.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin, details) =>
      allowPermissionCheck(
        permissionQuery(permission, { ...details, requestingUrl: requestingOrigin }),
        server?.origin,
      ),
  );
  window.webContents.on("will-navigate", (event, target) => {
    if (server && new URL(target).origin === server.origin) return;
    event.preventDefault();
    const external = externalLink(target);
    if (external) void shell.openExternal(external);
  });
  // Every method of a destroyed BrowserWindow throws, and closing the window is
  // exactly what leads to `before-quit`: a stale handle there threw inside the
  // quit handler, after it had already cancelled the quit, and the shutdown
  // that flushes the transcript and stops the child runtimes never ran.
  window.on("closed", () => {
    window = undefined;
  });
  installMenu();

  recentWorkspace = await readRecentWorkspace(
    join(app.getPath("userData"), "workspace.json"),
  );
  if (await readableDirectory(options.workspace)) {
    await openWorkspace(options.workspace!);
  } else {
    await openNormalChat();
    if (options.workspace) {
      await dialog.showMessageBox(window, {
        type: "warning",
        title: "Workspace unavailable",
        message: `${options.workspace} is not a readable directory. LocalHarness opened a normal chat instead.`,
      });
    }
  }
}

if (gotLock) {
  app.whenReady().then(() => boot()).catch(async (error) => {
    await dialog.showMessageBox({
      type: "error",
      title: "LocalHarness could not start",
      message: String(error),
    });
    app.quit();
  });
}

// Quitting is deferred until the host is down. The default quit would kill the
// process with the transcript unflushed and MCP, LSP and background child
// processes still running, so the event is cancelled once, the window hidden so
// the app still feels closed, and the real quit follows the shutdown.
//
// Hiding is best-effort and guarded twice: the window may already be gone (this
// path is reached by closing it), and nothing here may throw — the quit has been
// cancelled by the line above, so an exception would leave the app running with
// no window and its child processes alive.
app.on("before-quit", (event) => {
  if (closing) return;
  closing = true;
  event.preventDefault();
  try {
    if (window && !window.isDestroyed()) window.hide();
  } catch {
    // Already gone; the shutdown below is what matters.
  }
  void stopHost().finally(() => app.quit());
});

app.on("window-all-closed", () => app.quit());
