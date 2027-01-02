import { describe, expect, it } from "vitest";
import {
  CHAT_CONTAINER_ID,
  CHAT_VIEW_ID,
  FULLSCREEN_CONTAINER_ID,
  ChatFullscreenController,
  isPhoneDeviceInfo,
} from "../src/view/chatFullscreen.js";

const phone = {
  type: "device_info",
  screen: { width: 390, height: 844 },
  pointer: "coarse",
};
const desktop = {
  type: "device_info",
  screen: { width: 1440, height: 900 },
  pointer: "fine",
};

function fixture() {
  let listener: ((message: unknown) => void) | undefined;
  const posted: unknown[] = [];
  const view = {
    webview: {
      onDidReceiveMessage(callback: (message: unknown) => void) {
        listener = callback;
        return { dispose: () => { listener = undefined; } };
      },
      postMessage(message: unknown) {
        posted.push(message);
        return Promise.resolve(true);
      },
    },
  } as any;
  return {
    view,
    posted,
    emit(message: unknown) {
      listener?.(message);
    },
  };
}

function commands() {
  const calls: Array<{ command: string; args: unknown[] }> = [];
  return {
    calls,
    execute: async (command: string, ...args: unknown[]) => {
      calls.push({ command, args });
    },
  };
}

describe("phone chat fullscreen", () => {
  it("recognizes only the renderer screen and coarse-pointer signature", () => {
    expect(isPhoneDeviceInfo(phone)).toBe(true);
    expect(isPhoneDeviceInfo(desktop)).toBe(false);
    expect(isPhoneDeviceInfo({ ...phone, pointer: "fine" })).toBe(false);
    expect(isPhoneDeviceInfo({ ...phone, screen: { width: 600, height: 900 } })).toBe(false);
    expect(isPhoneDeviceInfo({ ...phone, type: "status" })).toBe(false);
  });

  it("moves and maximizes once for a phone, including duplicate reports", async () => {
    const { view } = fixture();
    const host = commands();
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: host.execute,
      post: () => undefined,
    });
    controller.attach(view);
    await Promise.all([
      controller.handleMessage(phone),
      controller.handleMessage(phone),
    ]);
    await controller.idle();
    expect(host.calls.filter((call) => call.command === "vscode.moveViews")).toHaveLength(1);
    expect(host.calls.filter((call) => call.command === "workbench.action.maximizeAuxiliaryBar")).toHaveLength(1);
    expect(host.calls[0]).toEqual({
      command: "vscode.moveViews",
      args: [{
        viewIds: [CHAT_VIEW_ID],
        destinationId: FULLSCREEN_CONTAINER_ID,
      }],
    });
  });

  it("does nothing for a PC report or for native desktop VS Code", async () => {
    for (const isWeb of [true, false]) {
      const { view } = fixture();
      const host = commands();
      const controller = new ChatFullscreenController({
        isWeb: () => isWeb,
        executeCommand: host.execute,
        post: () => undefined,
      });
      controller.attach(view);
      await controller.handleMessage(isWeb ? desktop : phone);
      await controller.idle();
      expect(host.calls).toEqual([]);
    }
  });

  it("ignores a missing workbench command without rejecting", async () => {
    const { view } = fixture();
    const calls: string[] = [];
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: async (command) => {
        calls.push(command);
        if (command === "workbench.action.maximizeAuxiliaryBar") {
          throw new Error("command not found");
        }
      },
      post: () => undefined,
    });
    controller.attach(view);
    await expect(controller.handleMessage(phone)).resolves.toBeUndefined();
    await controller.idle();
    expect(calls).toContain("vscode.moveViews");
    expect(calls).toContain("workbench.action.maximizeAuxiliaryBar");
    expect(calls.filter((command) => command === "vscode.moveViews")).toHaveLength(2);
    expect(calls.at(-1)).toBe(CHAT_VIEW_ID + ".focus");
  });

  it("handles a device message emitted as soon as the view listener is attached", async () => {
    const { view, emit } = fixture();
    const host = commands();
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: host.execute,
      post: () => undefined,
    });
    controller.attach(view);
    emit(phone);
    await controller.idle();
    expect(host.calls.some((call) => call.command === "workbench.action.maximizeAuxiliaryBar")).toBe(true);
  });

  it("can apply the layout again after a real renderer reload", async () => {
    const first = fixture();
    const firstHost = commands();
    const firstController = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: firstHost.execute,
      post: () => undefined,
    });
    firstController.attach(first.view);
    await firstController.handleMessage(phone);

    const second = fixture();
    const secondHost = commands();
    const secondController = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: secondHost.execute,
      post: () => undefined,
    });
    secondController.attach(second.view);
    second.emit(phone);
    await secondController.idle();
    expect(secondHost.calls.filter((call) => call.command === "vscode.moveViews")).toHaveLength(1);
    expect(secondHost.calls.filter((call) => call.command === "workbench.action.maximizeAuxiliaryBar")).toHaveLength(1);
  });

  it("does not maximize when the move command is unavailable", async () => {
    const { view } = fixture();
    const calls: string[] = [];
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: async (command) => {
        calls.push(command);
        throw new Error("command not found");
      },
      post: () => undefined,
    });
    controller.attach(view);
    await expect(controller.handleMessage(phone)).resolves.toBeUndefined();
    await controller.idle();
    expect(calls).toEqual(["vscode.moveViews"]);
  });

  it("returns to the original container when leaving fullscreen", async () => {
    const { view } = fixture();
    const host = commands();
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: host.execute,
      post: () => undefined,
    });
    controller.attach(view);
    await controller.handleMessage(phone);
    await controller.toggle();
    const moves = host.calls.filter((call) => call.command === "vscode.moveViews");
    expect(moves.at(-1)?.args).toEqual([{
      viewIds: [CHAT_VIEW_ID],
      destinationId: CHAT_CONTAINER_ID,
    }]);
    expect(host.calls.some((call) => call.command === "workbench.action.restoreAuxiliaryBar")).toBe(true);
  });

  it("can re-enter fullscreen with the toggle after leaving", async () => {
    const { view } = fixture();
    const host = commands();
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: host.execute,
      post: () => undefined,
    });
    controller.attach(view);
    await controller.handleMessage(phone);
    await controller.toggle();
    await controller.toggle();
    expect(host.calls.filter((call) => call.command === "vscode.moveViews")).toHaveLength(3);
    expect(host.calls.filter((call) => call.command === "workbench.action.maximizeAuxiliaryBar")).toHaveLength(2);
    expect(host.calls.filter((call) => call.command === "workbench.action.restoreAuxiliaryBar")).toHaveLength(1);
  });

  it("restores the sidebar and focuses the chat when Open Chat follows a file", async () => {
    const { view } = fixture();
    const host = commands();
    const controller = new ChatFullscreenController({
      isWeb: () => true,
      executeCommand: host.execute,
      post: () => undefined,
    });
    controller.attach(view);
    await controller.handleMessage(phone);
    await controller.openChat();
    expect(host.calls.some((call) => call.command === "workbench.action.restoreAuxiliaryBar")).toBe(true);
    expect(host.calls.filter((call) => call.command === "vscode.moveViews").at(-1)?.args).toEqual([{
      viewIds: [CHAT_VIEW_ID],
      destinationId: CHAT_CONTAINER_ID,
    }]);
    expect(host.calls.at(-1)?.command).toBe(CHAT_VIEW_ID + ".focus");
  });
});
