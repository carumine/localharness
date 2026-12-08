/**
 * `storage.consolidate` in the interactive CLI: each chat is handed to the
 * memory service when its session ends (`/new`, `/resume <id>`, exit), and a
 * chat the service did not acknowledge waits in the queue for the next
 * session.
 *
 * Off in three cases, each said at startup: the profile has no
 * `storage.consolidate` (or `enabled: false`), the storage key is locked (no
 * chat is written, so none can be handed over), or the workspace is held to
 * the `client` data class (its chats stay on this machine). A token file that
 * cannot be read does not stop the session: chats are queued, nothing is sent,
 * and the startup lines say why.
 */

import { homedir } from "node:os";
import { dirname } from "node:path";
import { type LocalHarnessConfig, privacyForWorkspace } from "@localharness/core";
import {
  type ChatStorage,
  ConsolidateStore,
  ConsolidateTokenError,
  type Consolidator,
  createConsolidator,
  globalConfigPath,
  readConsolidateToken,
} from "@localharness/tools-node";

export interface CliConsolidation {
  /** Present when chats of this session are handed over. */
  consolidator?: Consolidator;
  /** Lines for the startup card. */
  notes: string[];
  /** What happened since startup, said at exit: never chat text. */
  messages: string[];
}

export async function openConsolidation(input: {
  config: LocalHarnessConfig;
  workspaceRoot: string;
  profile: string;
  env: NodeJS.ProcessEnv;
  /** True when encryption is required and the key is not unlocked. */
  locked: boolean;
  /** The session's storage, created after this; read only when a chat is delivered. */
  storage: () => ChatStorage;
}): Promise<CliConsolidation> {
  const settings = input.config.storage?.consolidate;
  if (settings === undefined) return { notes: [], messages: [] };
  if (input.locked) {
    return { notes: ["consolidate · off: the storage key is locked, so no chat is written"], messages: [] };
  }
  if (privacyForWorkspace(input.config, input.workspaceRoot, homedir()).dataClass === "client") {
    return {
      notes: ["consolidate · off in this workspace: privacy.dataClass client keeps its chats on this machine"],
      messages: [],
    };
  }
  const notes: string[] = [];
  const messages: string[] = [];
  let token: string | undefined;
  try {
    token = await readConsolidateToken(settings.tokenFile);
  } catch (error) {
    if (!(error instanceof ConsolidateTokenError)) throw error;
    notes.push(`consolidate · ${error.message}; chats are queued, nothing is sent`);
  }
  const consolidator = createConsolidator({
    config: settings,
    profile: input.profile,
    store: new ConsolidateStore({
      directory: dirname(globalConfigPath(input.env)),
      codec: () => input.storage().codec("consolidation"),
    }),
    ...(token === undefined ? {} : { token }),
    readEvents: (path) => input.storage().readEvents(path),
    log: (message) => {
      // At most the last fifty lines: a long session says what matters at exit.
      messages.push(message);
      if (messages.length > 50) messages.shift();
    },
  });
  if (settings.deleteAfterAck) notes.push(`consolidate · ${messages.shift() ?? ""}`);
  if (token !== undefined) {
    notes.push(
      `consolidate · chats handed to ${new URL(settings.endpoint).origin} when their session ends${
        settings.redact ? " · credentials masked" : ""
      }`,
    );
  }
  return { consolidator, notes, messages };
}
