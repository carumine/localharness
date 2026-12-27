/**
 * The tool catalog every host presents, composed once.
 *
 * Before this existed the three hosts each wrote their own array, and the
 * arrays had drifted: different order, different opt-in conditions, and a
 * change to the common surface had to be remembered three times. What is
 * genuinely host-specific stays an input — the editor's live buffers, the
 * bridge that can answer semantic questions, the process manager, the
 * adapters only that host can build — and the composition itself is here.
 *
 * The order is deliberate and shared: observation first (the map is the
 * intended entry point), then semantics, then execution, then the opt-ins.
 * A single order is also what makes the surface matrix comparable across
 * hosts instead of being three lists in three shapes.
 */

import { homedir } from "node:os";
import {
  isSensitivePath,
  privacyForWorkspace,
  toolResultCapBytes,
  type LocalHarnessConfig,
  type PrivacyConfig,
} from "@localharness/core";
import { createConsultTransport } from "@localharness/provider-anthropic";
import type { LspBridge } from "@localharness/lsp-bridge";
import type { ToolAdapter } from "@localharness/protocol";
import { consultProfileTool, type ConsultProfileToolOptions } from "./consultProfile.js";
import { delegateTaskTool, type DelegateToolOptions } from "./delegate.js";
import {
  artifactsDirectory,
  autoCommitAppliesTo,
  consultExpertTool,
  createArtifactTools,
  createBrowserTools,
  createConsultAudit,
  isSensitiveEnvironmentName,
  createBackgroundProcessTools,
  createDefaultTools,
  createMemoryTools,
  createLspTools,
  createWebTools,
  ensureArtifactServer,
  NOT_RECORDING_MESSAGE,
  resolveShell,
  runCommandTool,
  withVerifiedMutationCommit,
  privateConsultTool,
  type BackgroundProcessManager,
  type BrowserSessionManager,
  type ConsultApprovalFn,
  type ConsultTransport,
  type EditorConsultant,
  type LineCodec,
  type PrivateConsultOptions,
  type SessionMemory,
} from "@localharness/tools-node";
import { createArtifactHubTarget } from "./artifacts.js";

export interface HostToolComposition {
  workspaceRoot: string;
  config: LocalHarnessConfig;
  /**
   * Present when the host can answer semantic questions: VS Code delegates to
   * its installed providers, the CLI may own a stdio language server, and a
   * host without one simply exposes no LSP tools rather than empty ones.
   */
  lspBridge?: LspBridge;
  /**
   * Required before background processes can be offered at all: the opt-in is
   * a configuration flag, but the lifecycle owner is the host.
   */
  processManager?: BackgroundProcessManager;
  /**
   * The chat's browser session (browserManagerFor). Required before the
   * browser tools can be offered, like the process manager: the `browser:`
   * section is the opt-in, the lifecycle owner is the host.
   */
  browserManager?: BrowserSessionManager;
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
   * memory_forget are refused and an editor consultation leaves no folder.
   * Absent means recorded, as before recording could be turned off.
   */
  recording?: () => boolean;
  /** Test hooks for the worker-backed tools (delegate_task, profile consultant). */
  workers?: DelegateToolOptions & ConsultProfileToolOptions;
  /**
   * The VS Code host's bridge to the Claude Code extension, for
   * `consult.editor`. The other hosts have none, and a profile asking for an
   * editor consultant gets no consult_expert tool there.
   */
  editorConsultant?: EditorConsultant;
  /**
   * The private consultant (`consult.mode: abstract`). `approve` is the
   * host's preview of the exact bytes: without it the abstract consult_expert
   * is not offered at all (a headless run has no one to ask). The audit log
   * is written through `auditCodec`, the storage's codec, so it is encrypted
   * when the chats are. The rest are seams for tests.
   */
  consult?: HostConsultSeams;
}

export interface HostConsultSeams {
  approve?: ConsultApprovalFn;
  auditCodec?: () => LineCodec;
  auditPath?: string;
  /** The active profile's name, for the preview and the audit. */
  profile?: string;
  /** Where `consult.apiKeyEnv` is read; default process.env. */
  env?: NodeJS.ProcessEnv;
  transport?: ConsultTransport;
  vocabulary?: PrivateConsultOptions["vocabulary"];
}

/**
 * How much one `read_file` returns: `editing.maxReadFileChars`, held to the
 * share of the declared context window one tool result may take.
 *
 * The limit used to ignore the window: a profile with 262,144 characters and
 * a 45K-token window could read more than the window holds in one call. The
 * ceiling of core/turn/resultCap.ts would cut such a read anyway, from the
 * middle; held here instead, read_file stops at a line it names and the model
 * continues from there. Nine tenths of the ceiling leave room for the JSON
 * escaping of the text and the notices around it.
 *
 * Only a declared `model.contextSize` counts — a window that is merely probed
 * is not known when the tools are built, and the ceiling still covers it.
 */
export function readFileLimit(config: LocalHarnessConfig): number {
  const cap = toolResultCapBytes(config.model.contextSize, config.agent.toolResultContextShare);
  return cap === undefined
    ? config.editing.maxReadFileChars
    : Math.min(config.editing.maxReadFileChars, Math.floor(cap * 0.9));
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
  const tools = [
    ...createDefaultTools(workspaceRoot, {
      maxReadFileChars: readFileLimit(config),
      // The policy rules on a credential file named in a call; a search over
      // the tree names none, so it is told which files not to open.
      ...((config.tools.sensitiveFiles ?? "allow") === "allow"
        ? {}
        : { search: { withholdFile: isSensitivePath } }),
    }),
    ...(input.lspBridge
      ? createLspTools(workspaceRoot, input.lspBridge, {
          extended: config.tools.extendedCodeIntelligence,
        })
      : []),
    runCommandTool(workspaceRoot, shell, {
      allowSsh: config.tools.sshPolicy === "allow",
      timeouts: config.tools.commandTimeouts,
    }),
    ...(config.tools.backgroundProcesses && input.processManager
      ? createBackgroundProcessTools(workspaceRoot, shell, input.processManager, {
          allowSsh: config.tools.sshPolicy === "allow",
          maxAwaitMs: config.tools.commandTimeouts.maxMs,
        })
      : []),
    // `webPolicy: deny` keeps the web tools out of the catalogue: a tool the
    // model never sees is a query it never writes.
    // In client code a web query is admitted only by asking: a client
    // workspace (privacy.clientRoots) opened with `webPolicy: allow` gets no
    // web tools at all rather than unscanned queries.
    ...(config.tools.webPolicy === "deny" || (client && (config.tools.webPolicy ?? "allow") === "allow")
      ? []
      : createWebTools(config.web)),
    // Only when the profile names a consultant: a paid, remote second opinion.
    ...consultTools(input, privacy),
    // Only when the profile names workers: delegation to other profiles.
    ...(config.delegate
      ? [
          delegateTaskTool(workspaceRoot, config.delegate, {
            ...input.workers,
            parentTools: config.tools,
            // Client code goes only to workers on this profile's own endpoint.
            ...(client ? { clientEndpoint: config.model } : {}),
          }),
        ]
      : []),
    ...(input.memory ? createMemoryTools(input.memory, memoryToolOptions(input.recording)) : []),
    // Only when the profile enables artifacts: artifact_publish copies a page
    // into the host-owned folder; the read-only server starts on the first
    // publish, on the one address the profile names, else on loopback.
    ...(config.artifacts ? createArtifactTools(artifactToolOptions(workspaceRoot, config.artifacts)) : []),
    // Only with a `browser:` section, a host that owns the session, and a
    // policy that is not deny: a tool the model never sees is a page it never opens.
    ...(config.browser && input.browserManager && config.tools.browserPolicy !== "deny"
      ? createBrowserTools(input.browserManager)
      : []),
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

/**
 * The consultant a profile may have, under its privacy class.
 *
 * `mode: abstract` is the private consultant: offered only where a person can
 * approve the preview. The dossier consultants — the CLI (consult.command),
 * another profile (consult.profile), the Claude Code extension of this editor
 * (consult.editor, VS Code only) — only under `privacy.dataClass: public`; the
 * configuration already refuses them elsewhere, and the composition refuses
 * them again rather than trust that every caller validated.
 */
function consultTools(input: HostToolComposition, privacy: PrivacyConfig & { forcedByRoot: boolean }): ToolAdapter[] {
  const { workspaceRoot, config } = input;
  const consult = config.consult;
  if (!consult) return [];
  if (consult.mode === "abstract") {
    const seams = input.consult ?? {};
    if (!seams.approve || !consult.apiKeyEnv) return [];
    // A client workspace reached through privacy.clientRoots needs the same
    // declared retention a client profile needs to load.
    if (privacy.forcedByRoot && consult.retention === undefined) return [];
    // Read when the catalogue is composed, like the model's key: a host
    // reads its environment at start, not at every call.
    // The key's variable must be one the child-environment filter withholds
    // from run_command and every other process the model starts.
    const visible = !isSensitiveEnvironmentName(consult.apiKeyEnv);
    const value = visible ? undefined : (seams.env ?? process.env)[consult.apiKeyEnv];
    const apiKey = () => (value === undefined || value === "" ? undefined : value);
    return [
      privateConsultTool(workspaceRoot, consult, {
        privacy: {
          dataClass: privacy.dataClass,
          blockedTerms: privacy.blockedTerms,
          allowedTerms: privacy.allowedTerms,
          onFinding: privacy.onFinding,
        },
        approve: seams.approve,
        transport:
          seams.transport ??
          createConsultTransport({ apiKey, ...(consult.baseUrl ? { baseUrl: consult.baseUrl } : {}) }),
        audit: createConsultAudit({
          ...(seams.auditPath ? { path: seams.auditPath } : {}),
          ...(seams.auditCodec ? { codec: seams.auditCodec } : {}),
        }),
        hasKey: () => apiKey() !== undefined,
        ...(visible
          ? {
              keyNameProblem:
                `consult.apiKeyEnv "${consult.apiKeyEnv}" would be visible to the model's commands: use a name containing KEY, SECRET, TOKEN or PASSWORD (for example ANTHROPIC_API_KEY)`,
            }
          : {}),
        ...(seams.profile ? { profile: seams.profile } : {}),
        ...(input.recording ? { recording: input.recording } : {}),
        ...(seams.vocabulary ? { vocabulary: seams.vocabulary } : {}),
      }),
    ];
  }
  if (privacy.dataClass !== "public") return [];
  if (consult.editor && !input.editorConsultant) return [];
  return [
    consult.profile
      ? consultProfileTool(workspaceRoot, { ...consult, profile: consult.profile }, { ...input.workers, parentTools: config.tools })
      : consultExpertTool(workspaceRoot, consult, {
          ...(input.editorConsultant ? { editor: input.editorConsultant } : {}),
          ...(input.recording ? { keepExchange: input.recording } : {}),
        }),
  ];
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
