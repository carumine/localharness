/**
 * Validation of the `history:` section — the shared work history.
 *
 * A history entry is a short fact about the work (a session, a decision, a
 * result, a measurement, a solved problem, a procedure) written by the model
 * when a session ends or its context is compacted. Entries are an event of the
 * transcript, so they follow its recording and encryption rules; with
 * `share: true` they are also sent to a history service (another machine on
 * the private network), which is how several devices build one history.
 *
 * Everything is opt-in, and sharing twice over: without the section nothing
 * happens, and with it `share` is false until the profile says otherwise.
 * A profile that works on code which must not leave the machine keeps
 * `share: false`: its entries stay in its own transcripts.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalEnvironmentVariable,
  optionalNumber,
  optionalString,
} from "./primitives.js";
import type { HistoryConfig } from "./types.js";

export const HISTORY_KEYS = [
  "enabled",
  "endpoint",
  "tokenEnv",
  "tokenFile",
  "share",
  "category",
  "inject",
  "injectCount",
  "injectMaxChars",
  "cloud",
  "timeoutMs",
  "writeOnClose",
  "writeOnCompact",
] as const;

const CATEGORY = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

/** Build the section, or `undefined` when it is absent or disabled. */
export function buildHistory(
  history: Record<string, unknown>,
  present: boolean,
): HistoryConfig | undefined {
  if (!present) return undefined;
  const enabled = optionalBoolean(history, "history", "enabled");
  if (enabled === undefined) throw new ConfigError(`"history.enabled" is required`);
  if (!enabled) return undefined;

  const share = optionalBoolean(history, "history", "share") ?? false;
  const inject = optionalBoolean(history, "history", "inject") ?? false;
  const rawEndpoint = optionalString(history, "history", "endpoint");
  let endpoint: string | undefined;
  if (rawEndpoint !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(rawEndpoint);
    } catch {
      throw new ConfigError(`"history.endpoint" is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError(`"history.endpoint" must be http or https`);
    }
    endpoint = parsed.toString().replace(/\/+$/u, "");
  }
  const tokenEnv = optionalEnvironmentVariable(history, "history", "tokenEnv");
  const tokenFile = optionalString(history, "history", "tokenFile");
  if ((share || inject) && endpoint === undefined) {
    throw new ConfigError(`"history.endpoint" is required with share or inject`);
  }
  if ((share || inject) && tokenEnv === undefined && tokenFile === undefined) {
    throw new ConfigError(`"history.tokenEnv" or "history.tokenFile" is required with share or inject`);
  }
  if (tokenEnv !== undefined && tokenFile !== undefined) {
    throw new ConfigError(`"history.tokenEnv" and "history.tokenFile" are alternatives: keep one`);
  }
  const category = optionalString(history, "history", "category");
  if (category !== undefined && !CATEGORY.test(category)) {
    throw new ConfigError(
      `"history.category" must be a lowercase path such as "area/project/technology"`,
    );
  }
  const cloud = optionalBoolean(history, "history", "cloud");
  return {
    share,
    inject,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(tokenEnv === undefined ? {} : { tokenEnv }),
    ...(tokenFile === undefined ? {} : { tokenFile }),
    ...(category === undefined ? {} : { category }),
    ...(cloud === undefined ? {} : { cloud }),
    injectCount:
      optionalNumber(history, "history", "injectCount", { integer: true, min: 1, max: 10 }) ?? 5,
    injectMaxChars:
      optionalNumber(history, "history", "injectMaxChars", { integer: true, min: 200, max: 8_000 }) ??
      1_500,
    timeoutMs:
      optionalNumber(history, "history", "timeoutMs", { integer: true, min: 500, max: 30_000 }) ??
      4_000,
    writeOnClose: optionalBoolean(history, "history", "writeOnClose") ?? true,
    writeOnCompact: optionalBoolean(history, "history", "writeOnCompact") ?? true,
  };
}
