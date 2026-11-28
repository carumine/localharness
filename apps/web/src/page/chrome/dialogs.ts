/** The dialogs besides settings: the diagnostics report, the mirrored chat, the lightbox. */
import { api } from "../core/api.js";
import {
  byId,
  diagnosticDialog,
  diagnosticText,
  lightbox,
  lightboxImage,
  mirrorDialog,
  settingsDialog,
} from "../core/dom.js";
import { t } from "../core/preferences.js";
import { copyText, errorMessage, showToast } from "../core/ui.js";
import { closeDrawerOnPhone } from "./sidebar.js";

export function wireDialogs(): void {
  // A click on a dialog's own backdrop closes it: the dialog box is the element,
  // the backdrop is outside its content box.
  for (const dialog of [settingsDialog, diagnosticDialog, mirrorDialog, lightbox]) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const inside = event.clientX >= box.left && event.clientX <= box.right &&
        event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside || dialog === lightbox) dialog.close();
    });
  }
  lightboxImage.addEventListener("click", () => lightbox.close());

  byId("diagnostics").addEventListener("click", () => {
    diagnosticText.textContent = t("preparingReport");
    closeDrawerOnPhone();
    diagnosticDialog.showModal();
    void api("/api/diagnostics")
      .then((report) => { diagnosticText.textContent = report.text; })
      .catch((error) => { diagnosticText.textContent = errorMessage(error); });
  });
  byId("closeDiagnostics").addEventListener("click", () => diagnosticDialog.close());
  byId("copyDiagnostics").addEventListener("click", () => {
    void copyText(diagnosticText.textContent ?? "").then((ok) => {
      if (ok) showToast(t("reportCopied"));
    });
  });
}
