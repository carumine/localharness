/**
 * The mirror settings of the extension, translated into the environment the
 * shared mirror code reads.
 *
 * Three places can name the mirror, and they are layered: the VS Code settings
 * `localharness.mirror.*` win, then the `LOCALHARNESS_MIRROR_*` variables, then
 * the `mirror:` section of config.yaml, which is where a user writes it once
 * for the CLI and the editor together. The settings stay because a VS Code
 * launched from a desktop icon does not inherit the shell's environment, and
 * because someone who set them before config.yaml had a section keeps working.
 * A setting that is empty leaves the layer below alone.
 *
 * The token itself is never a setting nor a key of the file: settings are plain
 * JSON on disk and end up in settings sync. It stays in a file the hub was
 * started with, mode 600.
 */

import * as vscode from "vscode";
import type { MirrorConfig } from "@localharness/core";
import {
  MIRROR_HOST_ENV,
  MIRROR_REDACT_ENV,
  MIRROR_TOKEN_FILE_ENV,
  MIRROR_URL_ENV,
  mirrorEnvWithConfig,
} from "@localharness/tools-node";
import type { MirrorControlConfig } from "./mirrorControl.js";

export const MIRROR_URL_SETTING = "mirror.url";
export const MIRROR_TOKEN_FILE_SETTING = "mirror.tokenFile";
export const MIRROR_HOST_SETTING = "mirror.host";
export const MIRROR_REDACT_SETTING = "mirror.redact";

/**
 * The environment the mirror reads: the settings over the process env, and
 * both over config.yaml's `mirror:` section.
 *
 * `redact` is a boolean whose default is `false`, so only a value the user
 * actually wrote counts as a setting: written `false` turns masking off for
 * this editor even when the file or the environment turns it on; not written,
 * it leaves them alone.
 */
export function mirrorEnv(
  env: NodeJS.ProcessEnv = process.env,
  file?: MirrorConfig,
): NodeJS.ProcessEnv {
  const settings = vscode.workspace.getConfiguration("localharness");
  const text = (key: string): string => (settings.get<string>(key, "") ?? "").trim();
  const url = text(MIRROR_URL_SETTING);
  const tokenFile = text(MIRROR_TOKEN_FILE_SETTING);
  const host = text(MIRROR_HOST_SETTING);
  const redact = settings.inspect<boolean>(MIRROR_REDACT_SETTING)?.globalValue;
  return mirrorEnvWithConfig(
    {
      ...env,
      ...(url === "" ? {} : { [MIRROR_URL_ENV]: url }),
      ...(tokenFile === "" ? {} : { [MIRROR_TOKEN_FILE_ENV]: tokenFile }),
      ...(host === "" ? {} : { [MIRROR_HOST_ENV]: host }),
      ...(typeof redact === "boolean" ? { [MIRROR_REDACT_ENV]: redact ? "on" : "off" } : {}),
    },
    file,
  );
}

/**
 * Where the mirror's hub comes from, as `/status` names it, in the order the
 * layers win. Undefined when no layer names a hub.
 */
export function mirrorOrigin(
  env: NodeJS.ProcessEnv = process.env,
  file?: MirrorConfig,
): string | undefined {
  const settings = vscode.workspace.getConfiguration("localharness");
  if ((settings.get<string>(MIRROR_URL_SETTING, "") ?? "").trim() !== "") {
    return `setting localharness.${MIRROR_URL_SETTING}`;
  }
  if ((env[MIRROR_URL_ENV] ?? "").trim() !== "") return MIRROR_URL_ENV;
  if ((file?.url ?? "").trim() !== "") return "config.yaml";
  return undefined;
}

/**
 * The same four things read as plain values, for the Remote control switch.
 *
 * `mirrorSettingsFromEnv` refuses a half-set configuration — the right answer
 * for an environment someone exported, because they believe they set both. The
 * switch reads it differently on purpose: a hub URL with no token file is not a
 * mistake to report but the next question to ask, so this returns what is there
 * and lets the dialog ask for what is missing.
 */
export function mirrorConfig(
  env: NodeJS.ProcessEnv = process.env,
  file?: MirrorConfig,
): MirrorControlConfig {
  const merged = mirrorEnv(env, file);
  return {
    hubUrl: (merged[MIRROR_URL_ENV] ?? "").trim(),
    tokenFile: (merged[MIRROR_TOKEN_FILE_ENV] ?? "").trim(),
    host: (merged[MIRROR_HOST_ENV] ?? "").trim(),
    redact: (merged[MIRROR_REDACT_ENV] ?? "").toLowerCase() === "on",
  };
}
