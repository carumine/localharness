/**
 * Phone-sized chat layout, driven by the chat webview rather than by the
 * sidebar width. VS Code's extension host has no screen or pointer APIs, so the
 * renderer reports the device once when its page is loaded.
 *
 * The workbench commands are deliberately best-effort: `vscode` ^1.90 and
 * older workbench builds do not necessarily know `vscode.moveViews` or the
 * secondary sidebar. A missing command must not become an extension error.
 */

import * as vscode from "vscode";

export const CHAT_VIEW_ID = "localharness.chatView";
export const CHAT_CONTAINER_ID = "workbench.view.extension.localharness";
export const FULLSCREEN_CONTAINER_ID = "workbench.view.extension.localharness_fullscreen";

export const DEVICE_INFO_MESSAGE = "device_info";
export const TOGGLE_FULLSCREEN_MESSAGE = "toggle_fullscreen";
export const FULLSCREEN_STATE_MESSAGE = "fullscreen_state";

export interface ChatFullscreenState {
  maximized: boolean;
  inSecondarySidebar: boolean;
}

export interface ChatFullscreenOptions {
  isWeb?: () => boolean;
  executeCommand?: (command: string, ...args: unknown[]) => PromiseLike<unknown>;
  post?: (message: unknown) => void;
}

interface DeviceInfo {
  screen?: unknown;
  pointer?: unknown;
  coarsePointer?: unknown;
  coarse?: unknown;
  width?: unknown;
  height?: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function finiteDimension(value: unknown): number | undefined {
  const dimension = typeof value === "number" ? value : Number(value);
  return Number.isFinite(dimension) && dimension > 0 ? dimension : undefined;
}

/** True only for the phone signature requested from the renderer. */
export function isPhoneDeviceInfo(raw: unknown): boolean {
  const message = record(raw);
  if (!message || message.type !== DEVICE_INFO_MESSAGE) return false;
  const info = message as DeviceInfo;
  const screen = record(info.screen);
  const width = finiteDimension(screen?.width ?? info.width);
  const height = finiteDimension(screen?.height ?? info.height);
  if (width === undefined || height === undefined) return false;
  const coarse = info.pointer === "coarse" || info.coarsePointer === true || info.coarse === true;
  return coarse && Math.min(width, height) < 600;
}

/**
 * Owns the layout state for one extension host. The state survives a view
 * rebuild (remote mode changes), while a real browser reload creates a new
 * controller and can re-apply the phone layout.
 */
export class ChatFullscreenController {
  private view: vscode.WebviewView | undefined;
  private listener: vscode.Disposable | undefined;
  private maximized = false;
  private inSecondarySidebar = false;
  private automaticStarted = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly isWeb: () => boolean;
  private readonly executeCommand: (command: string, ...args: unknown[]) => PromiseLike<unknown>;
  private readonly post: (message: unknown) => void;

  constructor(options: ChatFullscreenOptions = {}) {
    this.isWeb = options.isWeb ?? (() =>
      vscode.env.uiKind !== undefined && vscode.env.uiKind === vscode.UIKind.Web);
    this.executeCommand = options.executeCommand ??
      ((command, ...args) => vscode.commands.executeCommand(command, ...args));
    this.post = options.post ?? ((message) => {
      const view = this.view;
      if (!view) return;
      void Promise.resolve(view.webview.postMessage(message)).then(undefined, () => undefined);
    });
  }

  /** Attach before asynchronous chat initialization, so early messages count. */
  attach(view: vscode.WebviewView): vscode.Disposable {
    this.view = view;
    this.listener?.dispose();
    const listener = view.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(message);
    });
    this.listener = listener;
    return {
      dispose: () => {
        listener.dispose();
        if (this.listener === listener) this.listener = undefined;
        if (this.view === view) this.view = undefined;
      },
    };
  }

  /** Awaitable for tests and for the extension's explicit Open Chat command. */
  async handleMessage(raw: unknown): Promise<void> {
    const message = record(raw);
    if (!message) return;
    if (message.type === TOGGLE_FULLSCREEN_MESSAGE) {
      await this.toggle();
      return;
    }
    if (!isPhoneDeviceInfo(raw) || !this.isWeb() || this.automaticStarted) return;
    // Mark before the first await: duplicate screen reports cannot start a
    // second move/maximize sequence while the first one is still running.
    this.automaticStarted = true;
    await this.enqueue(() => this.enter());
  }

  async toggle(): Promise<void> {
    await this.enqueue(() => this.maximized || this.inSecondarySidebar ? this.exit() : this.enter());
  }

  /** Open Chat is also the one-tap route back after an editor was opened. */
  async openChat(): Promise<void> {
    await this.enqueue(async () => {
      if (this.maximized || this.inSecondarySidebar) await this.exit();
      else await this.command(CHAT_VIEW_ID + ".focus");
    });
  }

  async idle(): Promise<void> {
    await this.queue;
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async command(command: string, ...args: unknown[]): Promise<boolean> {
    try {
      const result = await this.executeCommand(command, ...args);
      // Some workbench versions report an unsuccessful move with `false`
      // instead of rejecting. A normal void result still counts as success.
      return result !== false;
    } catch {
      // Unknown commands and old-workbench preconditions are expected here.
      return false;
    }
  }

  private async enter(): Promise<void> {
    if (this.maximized) return;
    const moved = await this.command("vscode.moveViews", {
      viewIds: [CHAT_VIEW_ID],
      destinationId: FULLSCREEN_CONTAINER_ID,
    });
    if (!moved) return;
    this.inSecondarySidebar = true;
    // If this command is absent, leave the view in its original container.
    // In particular, never maximize an unrelated auxiliary-bar view.
    const maximized = await this.command("workbench.action.maximizeAuxiliaryBar");
    if (!maximized) {
      await this.command("vscode.moveViews", {
        viewIds: [CHAT_VIEW_ID],
        destinationId: CHAT_CONTAINER_ID,
      });
      this.inSecondarySidebar = false;
      await this.command(CHAT_VIEW_ID + ".focus");
      this.publish();
      return;
    }
    this.maximized = true;
    await this.command(CHAT_VIEW_ID + ".focus");
    this.publish();
  }

  private async exit(): Promise<void> {
    if (this.maximized) await this.command("workbench.action.restoreAuxiliaryBar");
    this.maximized = false;
    if (this.inSecondarySidebar) {
      await this.command("vscode.moveViews", {
        viewIds: [CHAT_VIEW_ID],
        destinationId: CHAT_CONTAINER_ID,
      });
      this.inSecondarySidebar = false;
      // Entering opened the secondary sidebar; an empty one would keep half of
      // a phone screen.
      await this.command("workbench.action.closeAuxiliaryBar");
    }
    await this.command(CHAT_VIEW_ID + ".focus");
    this.publish();
  }

  private publish(): void {
    const state: ChatFullscreenState = {
      maximized: this.maximized,
      inSecondarySidebar: this.inSecondarySidebar,
    };
    this.post({ type: FULLSCREEN_STATE_MESSAGE, ...state });
  }
}
