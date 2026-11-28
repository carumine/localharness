/**
 * artifact_publish: the model's hand on the artifact store.
 *
 * The boundary is asymmetric and each half is enforced where it belongs:
 * the SOURCE is resolved through resolveRealWithinWorkspace (lexical and
 * physical checks — a symlink inside the workspace may not point out of it),
 * the DESTINATION is host-computed from a date, a sanitized slug and a
 * content hash, and re-checked to stay inside the artifacts directory. The
 * model names a file to publish; it never names where the copy lands.
 *
 * The founding rule holds here as everywhere: `execute` reports, `verify`
 * looks again — the published bytes are re-read and re-hashed, and the index
 * is searched for the entry the execution claims to have written.
 *
 * Three kinds: an HTML page, a Markdown document (.md) and an SVG diagram
 * (.svg). Publishing the same workspace file again is the next version of the
 * same artifact; every version stays on disk. The outcome carries one
 * `system` observation (artifactObservationMessage) that the surfaces read to
 * list the artifacts of a chat, so no host has to route anything new.
 */

import { readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, relative, sep } from "node:path";
import {
  artifactObservationMessage,
  artifactUrlUnder,
  type PublishedArtifact,
  type RawExecution,
  type ToolAdapter,
  type Verification,
} from "@localharness/protocol";
import type { ArtifactHubTarget } from "./hubClient.js";
import {
  guardedExecute,
  observe,
  requireString,
  resolveRealWithinWorkspace,
  statKind,
  throwIfCancelled,
  ToolArgumentError,
} from "../common.js";
import {
  artifactDateFolder,
  artifactDestination,
  artifactDescription,
  artifactId,
  artifactKindOf,
  artifactName,
  artifactSlug,
  artifactTitle,
  extractHtmlTitle,
  MAX_ARTIFACT_BYTES,
  nextArtifactVersion,
  readArtifactIndex,
  sha256Hex,
  writeArtifactIndex,
  type ArtifactEntry,
} from "./store.js";

export interface ArtifactToolOptions {
  /** Absolute workspace root the source file must live in. */
  workspaceRoot: string;
  /** Absolute artifacts directory the copy lands in (host-resolved). */
  directory: string;
  /** Chat that publishes, recorded in the index for session-scoped lists. */
  sessionId?: string;
  /** Profile that publishes, recorded in the index for context. */
  profile?: string;
  /**
   * Base URL of the read-only server, when the profile configured a bind
   * host — or a function that yields it, starting the server on first use
   * (see ensureArtifactServer). Present, the tool returns a clickable
   * address; absent or undefined, publishing still works and the observation
   * says where the file landed instead. Ignored when `hub` is present: the
   * address a hub gives out is the hub's, and this host starts no listener.
   */
  serverUrl?: string | (() => Promise<string | undefined>);
  /**
   * The hub a copy of every publish is sent to, when the profile names one.
   * The copy on this machine is written either way; the hub decides only what
   * address the user is given.
   */
  hub?: ArtifactHubTarget;
}

/** First bytes inspected for an HTML marker; the rest is copied untouched. */
const HTML_SNIFF_BYTES = 8_192;

export function createArtifactTools(options: ArtifactToolOptions): ToolAdapter[] {
  return [artifactPublishTool(options)];
}

function artifactPublishTool(options: ArtifactToolOptions): ToolAdapter {
  const { workspaceRoot, directory } = options;
  return {
    spec: {
      name: "artifact_publish",
      description:
        "Publish a workspace file as an artifact the user opens next to the chat, in a browser " +
        "or on the phone: an HTML page (.html), a Markdown document (.md) or an SVG diagram " +
        "(.svg). Self-contained only: inline CSS and JS, nothing loaded from the network. " +
        "Publishing the same path again creates the next version of the same artifact. " +
        "The source stays in the workspace; a copy is published.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: {
            type: "string",
            description:
              "Path of the file in the workspace, e.g. artifacts/bench.html, artifacts/notes.md, artifacts/flow.svg",
          },
          title: {
            type: "string",
            description:
              "Short title of the page (max 200 characters). Absent: the <title> of the document, then the file name",
          },
          description: {
            type: "string",
            description: "One line that says what the page shows (max 500 characters)",
          },
        },
      },
      readonly: false,
      category: "artifacts",
    },
    execute: guardedExecute(
      async (args, context): Promise<RawExecution> => {
        const candidate = requireString(args, "path").trim();
        if (candidate === "") {
          throw new ToolArgumentError("INVALID_ARGS", "path must not be empty");
        }
        throwIfCancelled(context?.signal, "the artifact source check");

        // READ side: only inside the workspace, lexically and physically.
        const source = await resolveRealWithinWorkspace(workspaceRoot, candidate);
        if ((await statKind(source)) !== "file") {
          throw new ToolArgumentError(
            "NOT_A_FILE",
            `not a file: ${candidate}`,
          );
        }
        const content = await readFile(source);
        if (content.byteLength > MAX_ARTIFACT_BYTES) {
          throw new ToolArgumentError(
            "TOO_LARGE",
            `file is ${content.byteLength} bytes; an artifact is at most ${MAX_ARTIFACT_BYTES} bytes — publish a report, not a dataset dump`,
          );
        }
        const kind = artifactKindOf(source, content.subarray(0, HTML_SNIFF_BYTES));
        if (kind === undefined) {
          throw new ToolArgumentError(
            "NOT_AN_ARTIFACT",
            `${candidate} is not an HTML page, a Markdown document (.md) or an SVG diagram (.svg): ` +
              "write one of those (an HTML file must start with <!doctype html> or <html>, an SVG file must contain <svg)",
          );
        }

        const publishedAt = new Date();
        const sourceRelative = relative(workspaceRoot, source).split(sep).join("/");
        const title = artifactTitle(
          typeof args.title === "string" ? args.title : undefined,
          (kind === "html" ? extractHtmlTitle(content.toString("utf8")) : undefined) ?? basename(source),
        );
        const description = artifactDescription(args.description);
        const id = artifactId(content, source, publishedAt.getTime());
        const dateFolder = artifactDateFolder(publishedAt);
        const destination = artifactDestination(
          directory,
          dateFolder,
          artifactSlug(title),
          id,
          kind,
        );

        throwIfCancelled(context?.signal, "the artifact copy");
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, content);

        const index = await readArtifactIndex(directory);
        const name = artifactName(sourceRelative);
        const version = nextArtifactVersion(index, workspaceRoot, name);
        const entry: ArtifactEntry = {
          id,
          title,
          ...(description === undefined ? {} : { description }),
          // Forward slashes on every platform: the same path is a URL path.
          file: relative(directory, destination).split(sep).join("/"),
          kind,
          name,
          version,
          source: sourceRelative,
          workspace: workspaceRoot,
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          ...(options.profile === undefined ? {} : { profile: options.profile }),
          publishedAt: publishedAt.toISOString(),
          sizeBytes: content.byteLength,
          sha256: sha256Hex(content),
        };
        index.artifacts.push(entry);
        await writeArtifactIndex(directory, index);

        // The address handed out must be one that answers. With a hub, the
        // copy is sent BEFORE the address is chosen: the hub's URL appears only
        // if the hub took the bytes, and the surfaces fall back to the local
        // copy when there is no URL at all. Without a hub, this is the local
        // server of before, started on first use.
        const withoutUrl: Omit<PublishedArtifact, "url"> = {
          id,
          name,
          title,
          kind,
          version,
          file: entry.file,
          publishedAt: entry.publishedAt,
          sizeBytes: entry.sizeBytes,
          ...(description === undefined ? {} : { description }),
        };
        const hubResult = options.hub
          ? await options.hub.push(withoutUrl, content, entry.sha256)
          : undefined;
        const hubLanded = hubResult?.status === "published" || hubResult?.status === "duplicate";
        const base =
          options.hub === undefined
            ? typeof options.serverUrl === "function"
              ? await options.serverUrl()
              : options.serverUrl
            : undefined;
        // The hub names the address when it answers with one (its own
        // --published-base-url); the profile's publicBaseUrl is the fallback for
        // a hub that did not say.
        const url = options.hub
          ? hubLanded
            ? (hubResult.url ?? artifactUrlUnder(options.hub.publicBaseUrl, entry.file))
            : undefined
          : base === undefined
            ? undefined
            : artifactUrlUnder(base, entry.file);
        const published: PublishedArtifact = {
          ...withoutUrl,
          ...(url === undefined ? {} : { url }),
        };
        return {
          observations: [
            observe(
              "stdout",
              `published "${title}" version ${version} (${kind}, ${content.byteLength} bytes) as ${entry.file}; ` +
                `to update it, edit ${sourceRelative} and publish the same path again`,
            ),
            ...(url !== undefined
              ? [observe("stdout", `open ${url}`)]
              : options.hub
                ? [
                    observe(
                      "notice",
                      `the artifact hub did not take the copy (${hubResult?.status ?? "unknown"}: ` +
                        `${hubResult && "message" in hubResult ? hubResult.message : "no answer"}); ` +
                        `the address ${options.hub.publicBaseUrl}/… would 404, so none is given. ` +
                        `The copy is on this machine at ${destination}` +
                        (hubResult?.status === "unreachable"
                          ? "; the push is retried in the background, without a report"
                          : "; the push is not retried"),
                    ),
                  ]
                : [
                    observe(
                      "notice",
                      `no artifacts server is reachable for this profile: the copy is at ${destination}, but no http:// address can be given`,
                    ),
                  ]),
            // Read by the chat surfaces to list the artifacts; see protocol/artifacts.ts.
            observe("system", artifactObservationMessage(published)),
          ],
          // The copy lands outside the workspace on purpose; the store, not
          // the workspace diff, is what verify checks.
          changedPaths: [],
          verificationHint: {
            id,
            destination,
            sha256: entry.sha256,
            sizeBytes: entry.sizeBytes,
          },
        };
      },
    ),
    async verify(_args, raw): Promise<Verification> {
      const hint = raw.verificationHint as
        | { id?: string; destination?: string; sha256?: string; sizeBytes?: number }
        | undefined;
      if (hint?.destination === undefined || hint?.sha256 === undefined) {
        return { status: "failure", details: "nothing was published" };
      }
      let published: Buffer;
      try {
        published = await readFile(hint.destination);
      } catch {
        return {
          status: "failure",
          details: `the published file is not on disk: ${hint.destination}`,
        };
      }
      if (sha256Hex(published) !== hint.sha256) {
        return {
          status: "failure",
          details: `the file at ${hint.destination} does not hold the published bytes`,
        };
      }
      const index = await readArtifactIndex(directory);
      const recorded = index.artifacts.find((candidate) => candidate.id === hint.id);
      return recorded === undefined
        ? {
            status: "failure",
            details: "the file is on disk but the artifact index has no entry for it",
          }
        : {
            status: "success",
            details: `artifact "${recorded.title}" re-read from disk with the published bytes and present in the index`,
          };
    },
  };
}
