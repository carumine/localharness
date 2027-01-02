/**
 * Choose the credential for one remote connection.
 *
 * The manually stored key is the explicit choice and wins. Otherwise the
 * file from `remote.authTokenFile` is used only when its `remote.url` names
 * this exact origin; a different `localharness.remote.url` must not send the
 * file's credential to another host. The caller invokes this for every new
 * connection, so a changed file is noticed without reloading the view.
 */
import type { RemoteConfig } from "@localharness/core";
import { readAuthToken } from "@localharness/tools-node";
import type { RemoteTarget } from "./remoteUrl.js";

export async function resolveRemoteAuthToken(
  target: RemoteTarget,
  file: RemoteConfig | undefined,
  stored: string | undefined,
): Promise<string | undefined> {
  if (stored !== undefined && stored !== "") return stored;
  if (!file?.authTokenFile || file.url !== target.origin) return undefined;
  return readAuthToken(file.authTokenFile, "remote.authTokenFile");
}
