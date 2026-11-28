/**
 * The VS Code side of the consultation preview: the request in a read-only
 * tab of its own scheme, then a modal. Used by the local chat
 * (editorConsultApproval) and by the remote chat of a web host.
 */

import * as vscode from "vscode";
import { CONSULT_PREVIEW_SCHEME, SEND_CHOICE, type ConsultPreviewUi } from "./consultPreview.js";

/** Previews of private consultations, served read-only under their own scheme. */
const consultPreviews = new Map<string, string>();
let consultPreviewProviderRegistered = false;

export function vsCodeConsultPreviewUi(): ConsultPreviewUi {
  return {
    async show(id, text) {
      if (!consultPreviewProviderRegistered) {
        // Once per process: the provider lives as long as the extension host.
        vscode.workspace.registerTextDocumentContentProvider(CONSULT_PREVIEW_SCHEME, {
          provideTextDocumentContent: (uri) => consultPreviews.get(uri.path.replace(/^\//u, "").replace(/\.txt$/u, "")) ?? "",
        });
        consultPreviewProviderRegistered = true;
      }
      consultPreviews.set(id, text);
      const uri = vscode.Uri.parse(`${CONSULT_PREVIEW_SCHEME}:/${id}.txt`);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: true });
    },
    async ask(message, detail) {
      const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, SEND_CHOICE);
      return choice === SEND_CHOICE;
    },
    // Answered: the text leaves memory, and the tab, if still open, says so.
    forget(id) {
      consultPreviews.set(id, "This consultation preview was answered; the request is in the audit log if the chat was recorded.");
      setTimeout(() => consultPreviews.delete(id), 60_000).unref?.();
    },
  };
}
