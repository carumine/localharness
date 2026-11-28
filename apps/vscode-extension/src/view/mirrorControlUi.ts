/**
 * The questions the Remote control switch asks, in VS Code's own dialogs.
 *
 * They live in the extension host and not in the webview for one reason: the
 * two answers are a hub address and the path of a file holding that hub's token.
 * Anything typed into the chat box is recorded in the transcript, and the
 * transcript is exactly what the mirror copies to another machine — so a token
 * typed there would be copied to the hub and stay in its file after this chat
 * was forgotten. A native input box is not recorded anywhere.
 *
 * The token itself is never asked for, only the file it is in: the same rule the
 * hub follows for its own token, and the reason a rotated token takes effect on
 * the next toggle instead of living on in settings sync.
 */

import * as vscode from "vscode";
import { normalizeMirrorUrl } from "@localharness/tools-node";
import type { MirrorControlUi } from "../chat/mirrorControl.js";

const MASKED_ACTION = "Copy with credentials masked";
const PLAIN_ACTION = "Copy as recorded";
const STOP_ACTION = "Stop copying";

export function vsCodeMirrorControlUi(): MirrorControlUi {
  return {
    async askHubUrl(defaultValue: string): Promise<string | undefined> {
      return vscode.window.showInputBox({
        title: "LocalHarness: Mirror — where the copy goes",
        prompt: "The hub's address as the other device reaches it. The hub only shows the chat and queues text; nothing runs there.",
        value: defaultValue,
        placeHolder: "http://pi.local:8080",
        ignoreFocusOut: true,
        validateInput: (input) => {
          try {
            normalizeMirrorUrl(input, "hub URL");
            return undefined;
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        },
      });
    },
    async askTokenFile(defaultValue: string): Promise<string | undefined> {
      return vscode.window.showInputBox({
        title: "LocalHarness: Mirror — the hub's token file",
        prompt: "Path of the FILE holding the hub's token — the file the hub was started with, copied onto this machine (chmod 600). The token itself is never typed here, never recorded and never stored in settings.",
        value: defaultValue,
        placeHolder: "~/.localharness/mirror-token",
        ignoreFocusOut: true,
        validateInput: (input) =>
          input.trim() === "" ? "Enter the path of the token file" : undefined,
      });
    },
    async confirmStart(detail: string): Promise<"masked" | "plain" | undefined> {
      const choice = await vscode.window.showWarningMessage(
        "LocalHarness: copy this chat to another device?",
        { modal: true, detail },
        MASKED_ACTION,
        PLAIN_ACTION,
      );
      if (choice === undefined) return undefined;
      return choice === MASKED_ACTION ? "masked" : "plain";
    },
    async confirmStop(detail: string): Promise<boolean> {
      const choice = await vscode.window.showWarningMessage(
        "LocalHarness: stop copying this session's chats?",
        { modal: true, detail },
        STOP_ACTION,
      );
      return choice === STOP_ACTION;
    },
    inform: (text) => void vscode.window.showInformationMessage(`LocalHarness: ${text}`),
    error: (text) => void vscode.window.showErrorMessage(`LocalHarness: ${text}`),
  };
}
