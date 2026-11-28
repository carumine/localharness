/**
 * The browser session a host owns, matched to the active profile.
 *
 * Each host keeps one BrowserSessionManager per chat and asks this function for
 * it whenever it composes the tools: the same manager while the profile's
 * `browser:` section is the same, a new one (the old browser closed) when it
 * changed, and none when the section is absent or `browserPolicy` is `deny`.
 * Closing at the end of the chat stays with the host, where it closes its
 * process manager.
 */

import type { BrowserConfig, LocalHarnessConfig } from "@localharness/core";
import { BrowserSessionManager } from "@localharness/tools-node";

function sameBrowser(a: BrowserConfig, b: BrowserConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function browserManagerFor(
  current: BrowserSessionManager | undefined,
  workspaceRoot: string,
  config: LocalHarnessConfig,
): BrowserSessionManager | undefined {
  const wanted = config.browser !== undefined && config.tools.browserPolicy !== "deny" ? config.browser : undefined;
  if (current !== undefined && wanted !== undefined && current.workspaceRoot === workspaceRoot && sameBrowser(current.config, wanted)) {
    return current;
  }
  if (current !== undefined) void current.closeAll();
  return wanted === undefined ? undefined : new BrowserSessionManager({ workspaceRoot, config: wanted });
}
