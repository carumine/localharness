/**
 * The editor's preview of a private consultation (`consult.mode: abstract`).
 *
 * The exact request opens in a read-only editor tab — the whole text, the
 * body and its SHA-256, nothing shortened — and a modal asks whether to send
 * it. Dismissing the modal is a refusal. The flow is kept apart from the
 * `vscode` module so it can be tested without an editor.
 */

import { formatConsultPreview, type ConsultApprovalFn } from "@localharness/tools-node";

export const CONSULT_PREVIEW_SCHEME = "localharness-consult";
export const SEND_CHOICE = "Send these bytes";

export interface ConsultPreviewUi {
  /** Show the full preview text (read-only); resolves once it is on screen. */
  show(id: string, text: string): Promise<void>;
  /** A modal question; true only for an explicit "send". */
  ask(message: string, detail: string): Promise<boolean>;
  /** Drop the preview once answered. */
  forget?(id: string): void;
}

export function editorConsultApproval(ui: ConsultPreviewUi): ConsultApprovalFn {
  return async (preview) => {
    const text = formatConsultPreview(preview);
    try {
      await ui.show(preview.id, text);
      const approved = await ui.ask(
        `LocalHarness: send ${preview.bytes} bytes to Anthropic (${preview.recipient.model})?`,
        `The full request is open in the editor tab "consultation preview". SHA-256 ${preview.sha256}. ` +
          `Retention: ${preview.retention}. Nothing else leaves: no tools, no files, no workspace.`,
      );
      return { approved, surface: "vscode" };
    } finally {
      ui.forget?.(preview.id);
    }
  };
}
