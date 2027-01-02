/**
 * The tool catalog every host presents, composed once.
 *
 * Before this existed the three hosts each wrote their own array, and the
 * arrays had drifted: different order, different opt-in conditions, and a
 * change to the common surface had to be remembered three times. What is
 * genuinely host-specific stays an input — the editor's live buffers, the
 * process manager, the adapters only that host can build — and the composition
 * itself is here.
 *
 * The order is deliberate and shared: observation first (the map is the
 * intended entry point), then execution, then the opt-ins.
 * A single order is also what makes the surface matrix comparable across
 * hosts instead of being three lists in three shapes.
 */

import { homedir } from "node:os";
import {
  isSensitivePath,
  privacyForWorkspace,
  toolResultCapBytes,
  TURN_GUARDS,
  type LocalHarnessConfig,
} from "@localharness/core";
import type { ToolAdapter } from "@localharness/protocol";
import {
  artifactsDirectory,
  autoCommitAppliesTo,
  createArtifactTools,
  createBackgroundProcessTools,
  createDefaultTools,
  createMemoryTools,
  createWebTools,
  ensureArtifactServer,
  NOT_RECORDING_MESSAGE,
  resolveShell,
  runCommandTool,
  viewImageTool,
  withVerifiedMutationCommit,
  type BackgroundProcessManager,
  type SessionMemory,
} from "@localharness/tools-node";
import { createArtifactHubTarget } from "./artifacts.js";

export interface HostToolComposition {
  workspaceRoot: string;
  config: LocalHarnessConfig;
  /**
   * Existing profile/probe vision capability. A callback lets a host follow a
   * later probe without rebuilding the orchestrator; false omits view_image.
   */
  supportsImages?: boolean | (() => boolean);
  /** Current server window, read when a tool executes rather than at composition. */
  getContextSize?: () => number | undefined;
  /** Best-effort hook after read_file, used to warm project language servers. */
  onReadFile?: (absolutePath: string) => void;
  /** Host-owned lifecycle for long-running process tools. */
  processManager?: BackgroundProcessManager;
  /**
   * Adapters no other host can build — the MCP runtime's, or tools that exist
   * only inside an editor. They come last so a host extension can never
   * displace a common tool from its position.
   */
  hostTools?: readonly ToolAdapter[];
  /**
   * Host-side commit of every verified mutation on a dedicated branch
   * (localharness/auto). This is the undo path of the hosts with no Accept/Undo
   * review — CLI and Web: git revert/reset already work there, no review UI
   * and no in-memory session snapshots. The user's branch, index and working
   * tree are never touched. VS Code keeps its review flow and does not opt
   * in.
   */
  autoCommitVerifiedMutations?: boolean;
  /**
   * Session-owned memory for repeated host-commit notices. Hosts that rebuild
   * their orchestrator must pass the same map again; separate sessions pass
   * separate maps. The map is keyed by workspace root and shared by all four
   * verified mutation tools.
   */
  commitNoticeMemory?: Map<string, string>;
  /**
   * The profile's memory across sessions, when it has one: memory_save,
   * memory_search and memory_forget join the catalogue after the web tools.
   */
  memory?: SessionMemory;
  /**
   * Whether the active chat is being recorded. When it is not, memory_save and
   * memory_forget are refused. Absent means recorded, as before recording could
   * be turned off.
   */
  recording?: () => boolean;
}

/**
 * How much one `read_file` returns. The shared ceiling is held to the share
 * of the current context window one tool result may take; nine tenths of that
 * ceiling leave room for JSON escaping and the notices around the text.
 *
 * With a `getContextSize` callback the returned limit is itself a function, so
 * a probe that changes the window after composition is observed on the next
 * read. Without one, the declared profile window keeps the old static API.
 */
export function readFileLimit(
  config: LocalHarnessConfig,
  getContextSize?: () => number | undefined,
): number | (() => number) {
  const limit = (contextSize: number | undefined): number => {
    const cap = toolResultCapBytes(contextSize, TURN_GUARDS.toolResultContextShare);
    return cap === undefined
      ? TURN_GUARDS.maxReadFileChars
      : Math.min(TURN_GUARDS.maxReadFileChars, Math.floor(cap * 0.9));
  };
  return getContextSize === undefined
    ? limit(config.model.contextSize)
    : () => limit(getContextSize());
}

/** The write gate of the memory tools: refused while the chat is not recorded. */
function memoryToolOptions(recording: (() => boolean) | undefined) {
  return recording
    ? { writeRefusal: () => (recording() ? undefined : NOT_RECORDING_MESSAGE) }
    : {};
}

export function composeHostTools(input: HostToolComposition): ToolAdapter[] {
  const { workspaceRoot, config } = input;
  const shell = resolveShell(config.tools.shell);
  // The profile's class, or `client` inside a folder of privacy.clientRoots.
  const privacy = privacyForWorkspace(config, workspaceRoot, homedir());
  const client = privacy.dataClass === "client";
  const webTools = createWebTools(config.web).filter((tool) => {
    const base = config.tools.webPolicy ?? "allow";
    const specific =
      tool.spec.name === "web_search"
        ? config.tools.webSearchPolicy
        : tool.spec.name === "web_fetch"
          ? config.tools.webFetchPolicy
          : undefined;
    const policy = base === "deny" ? "deny" : (specific ?? base);
    // A denied tool is not offered; a client workspace never gets an
    // auto-admitted web call, even when a profile override says allow.
    return policy !== "deny" && !(client && policy === "allow");
  });
  const tools = [
    ...createDefaultTools(workspaceRoot, {
      maxReadFileChars: readFileLimit(config, input.getContextSize),
      onReadFile: input.onReadFile,
      // The policy rules on a credential file named in a call; a search over
      // the tree names none, so it is told which files not to open.
      ...((config.tools.sensitiveFiles ?? "allow") === "allow"
        ? {}
        : { search: { withholdFile: isSensitivePath } }),
    }),
    ...(input.supportsImages === undefined || input.supportsImages === false
      ? []
      : [
          viewImageTool(
            workspaceRoot,
            typeof input.supportsImages === "function"
              ? { isAvailable: input.supportsImages }
              : {},
          ),
        ]),
    runCommandTool(workspaceRoot, shell, {
      allowSsh: config.tools.sshPolicy === "allow",
      timeouts: config.tools.commandTimeouts,
    }),
    ...(input.processManager
      ? createBackgroundProcessTools(workspaceRoot, shell, input.processManager, {
          allowSsh: config.tools.sshPolicy === "allow",
          maxAwaitMs: config.tools.commandTimeouts.maxMs,
        })
      : []),
    // The catalogue and the admission policy use the same per-tool choice:
    // a tool the model never sees is a query it never writes.
    ...webTools,
    ...(input.memory ? createMemoryTools(input.memory, memoryToolOptions(input.recording)) : []),
    // Only when the profile enables artifacts: artifact_publish copies a page
    // into the host-owned folder; the read-only server starts on the first
    // publish, on the one address the profile names, else on loopback.
    ...(config.artifacts ? createArtifactTools(artifactToolOptions(workspaceRoot, config.artifacts)) : []),
    ...(input.hostTools ?? []),
  ];
  if (!input.autoCommitVerifiedMutations) return tools;
  // Only the mutations whose changed paths are declared and hash-verified are
  // committed; the predicate and the commit live in tools-node so every host
  // opting in gets identical semantics.
  // The host owns this map for the session and passes it again when it
  // rebuilds the orchestrator. A one-off composition gets a private map.
  const commitNoticeMemory = input.commitNoticeMemory ?? new Map<string, string>();
  return tools.map((tool) =>
    autoCommitAppliesTo(tool.spec.name)
      ? withVerifiedMutationCommit(tool, workspaceRoot, commitNoticeMemory)
      : tool,
  );
}

/** Where the artifacts server listens when a profile names no address. */
export const DEFAULT_ARTIFACTS_SERVER_HOST = "127.0.0.1";

function artifactToolOptions(
  workspaceRoot: string,
  artifacts: NonNullable<LocalHarnessConfig["artifacts"]>,
): Parameters<typeof createArtifactTools>[0] {
  const directory = artifactsDirectory(artifacts);
  const host = artifacts.serverHost ?? DEFAULT_ARTIFACTS_SERVER_HOST;
  return {
    workspaceRoot,
    directory,
    // A hub gives the address and this host starts no listener: the copy on
    // this machine is written either way, and the previews read it from disk.
    // Without a hub, the read-only server of before, on first publish.
    ...(artifacts.hub
      ? { hub: createArtifactHubTarget(artifacts.hub) }
      : {
          serverUrl: () =>
            ensureArtifactServer({ directory, host, port: artifacts.serverPort ?? 8087 }),
        }),
  };
}
