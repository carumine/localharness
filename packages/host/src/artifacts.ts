/**
 * Where a published artifact can be opened from a host on this machine.
 *
 * The facts of a publish travel in the transcript (protocol/artifacts.ts);
 * what only a host knows is its own artifacts folder. The CLI prints the line
 * these helpers build, the VS Code extension reads the local copy through
 * them, and both agree on the address: the server URL when the tool returned
 * one, else the copy's absolute path.
 */

import { join } from "node:path";
import type { ArtifactHubConfig, LocalHarnessConfig } from "@localharness/core";
import { isArtifactFile, type PublishedArtifact } from "@localharness/protocol";
import {
  ArtifactHubClient,
  artifactsDirectory,
  readArtifactHubTokenFile,
  type ArtifactHubPushResult,
  type ArtifactHubTarget,
} from "@localharness/tools-node";

/**
 * The copy's absolute path in this host's artifacts folder; undefined when
 * the profile has no artifacts or the relative path has another shape than
 * the store's (never joined unchecked).
 */
export function localArtifactPath(
  config: Pick<LocalHarnessConfig, "artifacts">,
  artifact: Pick<PublishedArtifact, "file">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!config.artifacts || !isArtifactFile(artifact.file)) return undefined;
  return join(artifactsDirectory(config.artifacts, env), ...artifact.file.split("/"));
}

/** The address to open: the server URL, else the local copy, else nothing. */
export function artifactLocation(
  config: Pick<LocalHarnessConfig, "artifacts">,
  artifact: PublishedArtifact,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return artifact.url ?? localArtifactPath(config, artifact, env);
}

/** `artifact "Bench" v2 · html → http://…`, the terminal's line for a publish. */
export function artifactNoticeLine(artifact: PublishedArtifact, location: string | undefined): string {
  return (
    `artifact "${artifact.title}" v${artifact.version} · ${artifact.kind}` +
    (location === undefined ? "" : ` → ${location}`)
  );
}

export interface ArtifactHubTargetOptions {
  /**
   * One line when the token file cannot be read at all — missing, world
   * readable, too short. Said once: the hub stays off for this process until
   * it is fixed and the host restarts, which is the same rule the mirror
   * follows with a locked keyring.
   */
  onProblem?: (message: string) => void;
  /** One line per push outcome, for a host that shows what left the machine. */
  onResult?: (artifact: PublishedArtifact, result: ArtifactHubPushResult) => void;
  /** Label of this machine in the hub's listing. Default the client's own. */
  origin?: string;
}

/**
 * The hub a profile named, as the seam `artifact_publish` uses.
 *
 * The token is read on the first publish rather than at startup: a profile
 * with artifacts enabled must start and answer with a hub that is unreachable
 * and a token file that is not there yet. The read is then cached — one
 * failure is reported once and every later publish takes the same quiet path,
 * so a missing token does not turn into a message per publish.
 *
 * Each publish waits for one bounded attempt, and retries continue in the
 * background: the address the tool hands out is only ever one the hub took.
 */
export function createArtifactHubTarget(
  hub: ArtifactHubConfig,
  options: ArtifactHubTargetOptions = {},
): ArtifactHubTarget {
  let opening: Promise<ArtifactHubClient | undefined> | undefined;
  const open = async (): Promise<ArtifactHubClient | undefined> => {
    try {
      return new ArtifactHubClient({
        url: hub.url,
        token: await readArtifactHubTokenFile(hub.tokenFile),
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        ...(options.onResult === undefined ? {} : { onResult: options.onResult }),
      });
    } catch (error) {
      options.onProblem?.(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };
  return {
    publicBaseUrl: hub.publicBaseUrl,
    push(artifact, content, sha256) {
      opening ??= open();
      return opening.then(async (client): Promise<ArtifactHubPushResult> => {
        if (client === undefined) {
          return {
            status: "unauthorized",
            message: `the push token in ${hub.tokenFile} could not be read`,
          };
        }
        const first = await client.pushOnce(artifact, content, sha256);
        // A hub that did not answer at all is worth another try, but not while
        // the turn waits for it: the retries keep going on their own.
        if (first.status === "unreachable") client.pushDetached(artifact, content, sha256);
        return first;
      });
    },
  };
}
