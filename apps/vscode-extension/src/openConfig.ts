/**
 * "LocalHarness: Open Configuration File": the one file every host reads,
 * opened in the editor. When it does not exist yet the command offers to
 * write the smallest profile that works, instead of leaving a new user with
 * the built-in defaults and "server not reachable".
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as vscode from "vscode";
import { globalConfigPath } from "@localharness/tools-node";

/** The smallest configuration that names an endpoint: README → Quick start has the rest. */
export const MINIMAL_CONFIG_YAML = `# LocalHarness configuration, read by the CLI, VS Code and the web host.
# README → Quick start and Configuration reference list every setting.
defaultProfile: local
profiles:
  local:
    model:
      apiBase: http://127.0.0.1:8080/v1
      model: local-model
`;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Open the configuration file, or offer to create it. `afterCreate` runs once
 * a new file was written, so the chat view can reread it.
 */
export async function openConfigurationFile(
  env: NodeJS.ProcessEnv = process.env,
  afterCreate?: () => void,
): Promise<void> {
  const path = globalConfigPath(env);
  if (!(await exists(path))) {
    const choice = await vscode.window.showInformationMessage(
      `LocalHarness: no configuration file at ${path}. Create one with a single profile for http://127.0.0.1:8080/v1?`,
      "Create",
    );
    if (choice !== "Create") return;
    await mkdir(dirname(path), { recursive: true });
    try {
      // "wx": never overwrite a file that appeared while the question was open.
      await writeFile(path, MINIMAL_CONFIG_YAML, { encoding: "utf8", mode: 0o600, flag: "wx" });
      afterCreate?.();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  await vscode.window.showTextDocument(document);
}
