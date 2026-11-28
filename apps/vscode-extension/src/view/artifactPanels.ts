/**
 * The editor side of the chat's "Artifacts" section: one preview panel per
 * artifact name beside the chat, "open in the browser" and "save as".
 *
 * Everything that can be decided without VS Code (validation, where the
 * bytes come from, the preview document and its policy) lives in
 * chat/artifactView.ts; this class only drives the editor.
 */

import { writeFile } from "node:fs/promises";
import * as vscode from "vscode";
import type { PublishedArtifact } from "@localharness/protocol";
import {
  artifactPreviewHtml,
  artifactProblemHtml,
  artifactSaveName,
  loadArtifactContent,
  remoteArtifactProblem,
  type ArtifactActionMessage,
  type ArtifactSource,
} from "../chat/artifactView.js";

export class ArtifactPanels {
  private readonly panels = new Map<string, vscode.WebviewPanel>();

  async handle(message: ArtifactActionMessage, source: ArtifactSource): Promise<void> {
    try {
      if (message.action === "preview") await this.preview(message.artifact, source);
      else if (message.action === "browser") await this.openInBrowser(message.artifact, source);
      else await this.saveAs(message.artifact, source);
    } catch (error) {
      void vscode.window.showErrorMessage(`LocalHarness: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  dispose(): void {
    for (const panel of this.panels.values()) panel.dispose();
    this.panels.clear();
  }

  private async preview(artifact: PublishedArtifact, source: ArtifactSource): Promise<void> {
    const loaded = await loadArtifactContent(artifact, source);
    // Markdown, local or remote, is escaped text in a <pre>: never the editor's
    // Markdown preview, which loads https images and would send a request out
    // the moment the artifact is opened.
    const scripts = loaded.ok && artifact.kind === "html";
    const title = `${artifact.title} · v${artifact.version}`;
    let panel = this.panels.get(artifact.name);
    if (panel === undefined) {
      panel = vscode.window.createWebviewPanel(
        "localharness.artifact",
        title,
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: scripts, enableCommandUris: false, localResourceRoots: [] },
      );
      const created = panel;
      created.onDidDispose(() => {
        if (this.panels.get(artifact.name) === created) this.panels.delete(artifact.name);
      });
      this.panels.set(artifact.name, created);
    } else {
      panel.webview.options = { enableScripts: scripts, enableCommandUris: false, localResourceRoots: [] };
      panel.title = title;
      panel.reveal(vscode.ViewColumn.Beside, true);
    }
    panel.webview.html = loaded.ok ? artifactPreviewHtml(artifact, loaded.content) : artifactProblemHtml(loaded.message);
  }

  private async openInBrowser(artifact: PublishedArtifact, source: ArtifactSource): Promise<void> {
    if (source.mode === "remote") {
      const problem = remoteArtifactProblem(artifact, source.label);
      if (problem !== undefined) {
        void vscode.window.showWarningMessage(problem);
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(artifact.url!));
      return;
    }
    // On this machine the server's address works, loopback included, and the
    // page gets the server's policy; without a server, the local copy.
    if (artifact.url !== undefined) {
      await vscode.env.openExternal(vscode.Uri.parse(artifact.url));
      return;
    }
    const loaded = await loadArtifactContent(artifact, source);
    if (loaded.ok && loaded.localPath !== undefined) {
      await vscode.env.openExternal(vscode.Uri.file(loaded.localPath));
    } else {
      void vscode.window.showWarningMessage(loaded.ok ? `"${artifact.title}" has no address to open.` : loaded.message);
    }
  }

  private async saveAs(artifact: PublishedArtifact, source: ArtifactSource): Promise<void> {
    const loaded = await loadArtifactContent(artifact, source);
    if (!loaded.ok) {
      void vscode.window.showWarningMessage(loaded.message);
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const name = artifactSaveName(artifact);
    const target = await vscode.window.showSaveDialog({
      ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, name) } : {}),
      saveLabel: "Save artifact",
    });
    if (target === undefined) return;
    await writeFile(target.fsPath, loaded.content);
    void vscode.window.showInformationMessage(`LocalHarness: saved "${artifact.title}" v${artifact.version} to ${target.fsPath}`);
  }
}
