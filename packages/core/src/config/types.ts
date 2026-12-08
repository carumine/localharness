/**
 * The configuration contract: every section a profile may declare, and what
 * each field is for. Declarations only — validation lives in ./validate.ts and
 * the built-in values in ./defaults.ts.
 */

import type { LoopBudgetConfig } from '../budget.js';
import type { SelfCorrectionConfig } from '../selfCorrection.js';
import type {
  ContextEpochPolicy,
  ContextHandoffPolicy,
  ToolRoutingPolicy,
} from '../turn/options.js';
import type { ObservationProjectionPolicy } from '../turn/observationProjection.js';
import type { StagnationLimits } from '../turn/stagnation.js';
import type { TurnCostLimits } from '../turn/cost.js';

/** Opt-in checkpoint after a run of read-only calls that changed nothing. */
export interface ProgressNudgePolicy {
  /** Successful read-only calls in a row, with no workspace change, before it fires. */
  afterReadOnlyCalls: number;
  /** Checkpoints in one human turn. */
  maxNudges: number;
}

export interface ModelConfig {
  /**
   * Which API the endpoint speaks. "openai" (default): an OpenAI-compatible
   * chat completions endpoint (llama-server, ik_llama, hosted catalogs).
   * "anthropic": the Anthropic Messages API, through the official SDK; apiBase
   * is then optional (a gateway) and the key comes from apiKeyEnv or the SDK's
   * own resolution. Today the hosts' chat model is always "openai"; workers
   * and consultants (delegate:, consult:) honour both.
   */
  provider?: "openai" | "anthropic";
  /** OpenAI-compatible endpoint, e.g. "http://127.0.0.1:8080/v1". */
  apiBase: string;
  /** Environment variable containing the Bearer token; never the token itself. */
  apiKeyEnv?: string;
  /** @deprecated Compatibility only; prefer apiKeyEnv so screenshots cannot leak it. */
  apiKey?: string;
  /** Model name sent to the server (llama-server ignores it). */
  model?: string;
  /** Explicit vision override for remote catalogs that omit capability metadata. */
  supportsImages?: boolean;
  /**
   * Refuse to work unless the endpoint's `/models` lists `model` (default
   * false). For a profile bound to one server: if the port answers with a
   * different model — another launch, the wrong preset — the session stops
   * before a request carries anything there.
   */
  requireListedModel?: boolean;
  /**
   * Text appended to the message shown when the endpoint does not answer,
   * such as where to start the server. Absent, the message is the bare fact.
   */
  unreachableHint?: string;
  /**
   * The context window, in tokens, of an endpoint that does not report one.
   * llama-server does, through /props; a remote OpenAI-compatible endpoint
   * does not, and without a size the context handoff, the context-pressure
   * stop and the context gauge all have nothing to measure against: a remote
   * profile with the handoff enabled once ran prompts of
   * 650,000 tokens and never handed one over. When the endpoint reports a
   * size too, the smaller of the two is used, so this can also hold a large
   * window to the size a profile is meant to work within.
   */
  contextSize?: number;
  temperature?: number;
  /**
   * Hard cap on tokens per generation, defaulted (not merely optional):
   * without it llama-server generates unbounded (n_predict = -1), which
   * turns one degenerate loop into minutes of runaway output.
   */
  maxOutputTokens?: number;
  /**
   * Sampling extensions forwarded verbatim to llama-server. Unset fields
   * keep whatever the server was launched with. repeatPenalty/repeatLastN
   * and dryMultiplier exist to counter verbatim repetition loops; DRY
   * (~0.8) is gentler on code than a global repeat penalty.
   */
  topK?: number;
  topP?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
  dryMultiplier?: number;
  /**
   * Per-request reasoning setting (llama-server >= 2026-07-24, upstream 26045).
   * "none" sets enable_thinking=false for the request, so a thinking model can
   * be silenced without relaunching the server with --reasoning off. Any other
   * value is sent both as the OpenAI-style `reasoning_effort` and as the
   * template variable of the same name; what it does is the template's
   * business. GLM-5.x knows `low` and `high` and reads everything else —
   * `medium` and `xhigh` included — as max. Unset keeps the server's launch
   * behaviour.
   *
   * The template renders the effort into the prompt, so it belongs to the
   * prefix the server caches: one value per session. Changing it mid-chat
   * makes the server read the whole conversation again.
   */
  reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh";
  /** Preserve provider reasoning in the next request's assistant history. */
  preserveThinking?: boolean;
  /**
   * Variables for the server's chat template, sent as `chat_template_kwargs`
   * with every request and nowhere else. For what a template reads under a
   * name of its own — GLM-5.x `clear_thinking`, an effort level outside
   * `reasoningEffort`'s list. A key set here wins over the one
   * `reasoningEffort` and `preserveThinking` derive.
   *
   * A template variable is part of the rendered prompt: changing one between
   * two requests of a chat changes the prefix and the server reads the whole
   * conversation again. Set it in the profile and leave it for the session.
   */
  chatTemplateKwargs?: Record<string, string | boolean | number>;
}

/**
 * Speech to text for the surfaces that can record. Absent means no microphone.
 *
 * It sits beside `model` rather than inside it because it is a second service,
 * with its own endpoint and its own failure: whisper.cpp answers here, the
 * chat model answers there. Declaring it per profile is also what keeps the
 * feature honest. What a microphone produces is a transcript that travels
 * onward to whatever endpoint `model.apiBase` names, so a profile pointed at a
 * third party simply leaves this section out and the surface has no microphone
 * to offer — a guard the config expresses, instead of a warning a user has to
 * remember.
 */
export interface TranscriptionConfig {
  /** whisper.cpp server base URL, e.g. "http://127.0.0.1:8100". */
  apiBase: string;
  /**
   * ISO-639-1 hint such as "it". Absent lets the server detect the language,
   * which it does badly on the first seconds of a short clip: a profile that
   * knows which language it is spoken to should say so.
   */
  language?: string;
  /** Per-request budget, milliseconds. */
  timeoutMs: number;
  /**
   * Hard cap on one recording, seconds. The surface stops the recorder at this
   * mark, so the ceiling is a property of the configured service rather than a
   * constant compiled into a client.
   */
  maxSeconds: number;
}

/** When a surface reads an answer aloud without being asked to. */
export type SpeechAutoplay = "voice" | "always" | "never";

/**
 * Text to speech for the surfaces that can play audio. Absent means no voice.
 *
 * The mirror image of `transcription:`, sitting beside it for the same reason:
 * a second service, with its own endpoint and its own failure. Declaring it per
 * profile is what keeps the feature honest in the other direction too. What a
 * voice reads aloud is the text of a conversation, so a profile pointed at a
 * third party simply leaves this section out and no answer is ever spoken —
 * a guard the config expresses, instead of a warning a user has to remember.
 */
export interface SpeechConfig {
  /** TTS server base URL, e.g. "http://127.0.0.1:8101". */
  apiBase: string;
  /**
   * Voice name, passed through to a service that accepts one. Absent lets the
   * service use the voice it was started with, which is the common case: a
   * local synthesiser is usually launched already bound to a model.
   */
  voice?: string;
  /** Per-request budget, milliseconds. */
  timeoutMs: number;
  /**
   * Ceiling on what one answer may read aloud, in characters. The surface cuts
   * on a sentence boundary below it and says the rest is in the chat, so the
   * number bounds how long anyone waits rather than truncating mid-word.
   */
  maxChars: number;
  /**
   * Which answers are spoken unprompted. "voice" speaks only the answers to
   * messages that were dictated, "always" every answer, "never" none — the
   * manual control on a message works in all three.
   */
  autoplay: SpeechAutoplay;
}

/**
 * A service that makes and edits pictures. Absent means no image mode.
 *
 * A third service beside `transcription:` and `speech:`, with its own endpoint
 * and its own failure: a diffusion server answers here, the chat model answers
 * there, and a request to one never passes through the other. Declaring it per
 * profile keeps the feature honest in the same way. What travels to this
 * endpoint is someone's photograph and the words describing what to do to it,
 * so a profile pointed at a third party simply leaves this section out and the
 * surface has no image mode to offer — a guard the config expresses, instead of
 * a warning a user has to remember.
 */
export interface ImagesConfig {
  /** OpenAI-compatible image server base URL, e.g. "http://127.0.0.1:8085". */
  apiBase: string;
  /** Per-request budget, milliseconds. */
  timeoutMs: number;
}

/**
 * A stronger model the local model may consult (`consult:`): architecture,
 * design, a problem it is stuck on. Absent, there is no consult_expert tool.
 * The answer is advice, never verification.
 */
export interface ConsultConfig {
  /**
   * Executable of the consultant, run in print mode inside the workspace
   * (e.g. "claude"). Either this or `profile`.
   */
  command?: string;
  /**
   * A profile of this file to consult instead of a command: the dossier goes
   * to that profile's model, which reads the workspace with read-only tools
   * through a bounded worker loop (see `delegate:`).
   */
  profile?: string;
  /**
   * The Claude Code extension of the same VS Code window as consultant: the
   * request opens prefilled in its panel, the user sends it, and Claude Code
   * writes its advice to a file the tool waits for. Only the VS Code host
   * offers it. Either this, `command` or `profile`.
   */
  editor?: "claude-code";
  /**
   * With `editor`: the Claude Code session to continue (its UUID), so the
   * advice comes from a conversation that already knows the project. Absent,
   * a new conversation.
   */
  session?: string;
  /** Model passed to the consultant (e.g. "claude-opus-5-5"); absent, its own default. Not with `editor`. */
  model?: string;
  /** Consultations allowed per session. */
  maxCalls: number;
  /** Budget for one consultation, milliseconds. */
  timeoutMs: number;
  /** Characters of `git diff` included in the dossier; 0 leaves the diff out. */
  maxDiffChars: number;
  /**
   * `abstract`: the private consultant. The local model writes the question
   * in a fixed form (problem, constraints, alternatives, question) with no
   * code and no names; the host scans it, the user approves the exact bytes,
   * and one request goes to the Anthropic Messages API without tools and
   * without the workspace. Absent: the dossier consultants above (only with
   * `privacy.dataClass: public`).
   */
  mode?: "abstract";
  /** With `mode: abstract`: the environment variable holding the Anthropic API key (never the key). */
  apiKeyEnv?: string;
  /** With `mode: abstract`: the provider-side retention the user declares, shown in every preview. */
  retention?: string;
  /** With `mode: abstract`: an alternative https base URL (a gateway); absent, the Anthropic API. */
  baseUrl?: string;
  /** With `mode: abstract`: output cap of the answer, tokens. */
  maxTokens?: number;
}

/** Who may see the code of a profile's workspace (`privacy.dataClass`). */
export type DataClass = "public" | "internal" | "client";

/**
 * The privacy class of a profile (`privacy:`). Absent, the profile is
 * `internal`.
 *
 * What the class governs, exactly: the external consultation
 * (`consult_expert`) in every class; in `client` also the web tools
 * (`tools.webPolicy` must be ask or deny) and delegation (workers only on the
 * profile's own endpoint, never `provider: anthropic`). It does not govern MCP
 * servers, the model endpoint of the profile itself, or what a command run in
 * the terminal sends.
 */
export interface PrivacyConfig {
  /**
   * `public`: the workspace may leave the machine (the dossier consultants).
   * `internal` (default): a consultation sends only an abstract question,
   * after scan and preview.
   * `client`: as internal, findings block, and web and delegation are held
   * as described above; a profile that breaks a rule does not load.
   */
  dataClass: DataClass;
  /**
   * Folders whose workspaces are client code whatever profile opens them:
   * there every profile is held to the `client` rules (no dossier
   * consultant, no web tools admitted without asking, workers on the same
   * endpoint only). Declared in any profile, applied to all of them.
   */
  clientRoots?: string[];
  /** Terms that must never leave the machine (client, project, product names). Case-insensitive. */
  blockedTerms: string[];
  /** Public terms the scanner must not treat as workspace identifiers. */
  allowedTerms: string[];
  /** What a scanner finding does: `block` the request, or `mask` it with placeholders. Secrets and code always block. */
  onFinding: "block" | "mask";
}

/**
 * Delegation to other profiles (`delegate:`): the `delegate_task` tool runs a
 * bounded, fresh-context agent loop on a named profile of this file and hands
 * its report back. Absent, there is no tool.
 */
export interface DelegateConfig {
  /** Profiles of this file the model may delegate to. */
  profiles: string[];
  /** Delegations allowed per session. */
  maxCalls: number;
  /** Generations one delegation may spend. */
  maxGenerations: number;
  /** Budget for one delegation, milliseconds. */
  timeoutMs: number;
  /** Whether a worker may be given the editing tools and the terminal. */
  allowWrites: boolean;
}

/**
 * Long-term memory across sessions (`memory:`): a SQLite store on the machine
 * LocalHarness runs on, an index of it in the system prompt and three tools
 * to save, search and forget. Absent, or `enabled: false`, there is none.
 */
export interface MemoryConfig {
  /** The SQLite file; absent, `memory.db` beside the global config file. */
  path?: string;
  /**
   * Keep an index of the workspace's code beside the memory and offer
   * `codebase_search` (default false). Uses the memory's embeddings when set.
   */
  codeIndex?: boolean;
  /** Characters of the memory index placed in the system prompt. */
  maxIndexChars: number;
  /**
   * An OpenAI-compatible `/embeddings` endpoint for semantic search. Absent,
   * search is full-text (SQLite FTS5, BM25) only.
   */
  embeddings?: MemoryEmbeddingsConfig;
}

/**
 * The shared work history (`history:`): entries written when a session ends or
 * is compacted, kept as a transcript event and, with `share`, sent to a
 * history service. Absent, or `enabled: false`, there is none.
 */
export interface HistoryConfig {
  /** Send entries to the history service (default false: they stay in the transcript). */
  share: boolean;
  /** Place the most recent entries of the current category in the system prompt (default false). */
  inject: boolean;
  /** Base URL of the history service; required with share or inject. */
  endpoint?: string;
  /** Environment variable holding the device token. */
  tokenEnv?: string;
  /** File holding the device token (first non-comment line). */
  tokenFile?: string;
  /** Category proposed for this profile's entries, e.g. "area/project/technology". */
  category?: string;
  /** Hide reserved entries when reading; absent, true for a hosted provider or a public endpoint. */
  cloud?: boolean;
  /** Entries placed in the prompt at startup (1-10, default 5). */
  injectCount: number;
  /** Characters of the prompt block at most (default 1500). */
  injectMaxChars: number;
  /** Timeout of a read from the service, milliseconds; a write waits at least 20 s. */
  timeoutMs: number;
  /** Ask the model for entries when a session ends (default true). */
  writeOnClose: boolean;
  /** Derive entries from the compaction summary (default true). */
  writeOnCompact: boolean;
}

export interface MemoryEmbeddingsConfig {
  apiBase: string;
  model?: string;
  apiKeyEnv?: string;
  timeoutMs: number;
}

export type AdmissionPolicy = "ask" | "allow" | "deny";
/** @deprecated alias kept for readability at call sites. */
export type FileWritesPolicy = AdmissionPolicy;
export type SshPolicy = "blocked" | "allow";

export type ShellChoice = "auto" | "powershell" | "cmd" | "sh" | "bash";

export interface ToolsConfig {
  /** How mutating filesystem tools are admitted. Readonly tools always run. */
  fileWritesPolicy: AdmissionPolicy;
  /** How terminal tools (ToolSpec.category === "terminal") are admitted. */
  terminalPolicy: AdmissionPolicy;
  /**
   * How MCP tools (ToolSpec.category === "mcp") are admitted. External
   * servers execute outside the host's verification reach, so this policy is
   * consulted BEFORE any readonly fast-path: an MCP server's own claim of
   * being read-only must never waive user consent.
   */
  mcpPolicy: AdmissionPolicy;
  /**
   * How MCP tools that their server declares read-only (`readOnlyHint` in the
   * tool's annotations) are admitted. Absent, they follow `mcpPolicy` like
   * every other MCP tool. The VS Code chat modes Ask and Allow set it, so
   * "Approve for me" no longer stops at a search a server says only reads,
   * while MCP tools that write still follow `mcpPolicy`. A `deny` in
   * `mcpPolicy` refuses them whatever this says.
   */
  mcpReadOnlyPolicy?: AdmissionPolicy;
  /**
   * Terminal command lines that destroy what cannot be brought back:
   * recursive or forced removal, removal outside the workspace, `git reset
   * --hard`, `git clean -f`, `find -delete`, `dd of=`, `truncate`, `mkfs`
   * and the other disk tools (core/config/destructiveCommand.ts). "ask"
   * (default) confirms them even when `terminalPolicy` — or a session mode
   * such as "Approve for me" — allows the terminal; "allow" leaves them to
   * `terminalPolicy`; "deny" refuses them. Not a session mode: no chat mode
   * changes it. A `deny` in `terminalPolicy` still refuses everything.
   */
  destructiveCommands?: AdmissionPolicy;
  /**
   * More command text to treat as destructive, matched anywhere in the line
   * without regard to case (`terraform destroy`, `kubectl delete`).
   */
  destructiveCommandPatterns?: string[];
  /**
   * How `delegate_task` and `consult_expert` are admitted. Both hand work, and
   * workspace content, to another model — a sub-agent or an external
   * consultant — so they are not admitted like a web search: by default the
   * user is asked. Ruled before the network category (a security review
   * found that with every other policy at "deny" they were still allowed).
   */
  delegationPolicy: AdmissionPolicy;
  /**
   * How the web tools (`web_search`, `web_fetch`) are admitted. "allow"
   * (default) keeps them as they always were, admitted without asking.
   * "ask" puts a confirmation before each call; "deny" does not even offer
   * them to the model, so a query that would carry workspace code to a search
   * engine cannot be written.
   */
  webPolicy: AdmissionPolicy;
  /**
   * Calls that name an environment, key or credential file (`.env`, Maven
   * `settings.xml`, kubeconfig, `*.jks`, SSH keys, ...; the list is
   * core/config/sensitiveFiles.ts): the file tools by their path argument, the
   * terminal by the obvious read-only commands (`cat .env`). "allow" (default)
   * leaves them to the other policies, "ask" confirms each, "deny" refuses
   * them. `search_text` skips such files unless "allow". Workers and
   * consultants refuse them whatever this says.
   */
  sensitiveFiles: AdmissionPolicy;
  /**
   * How the browser tools (ToolSpec.category === "browser") are admitted.
   * "ask" (default) confirms only `browser_open` (the URL) and
   * `browser_upload` (the files): the other actions run inside the session
   * that was approved and inside the origins the host enforces, and a prompt
   * before every click would make the tools useless. "allow" admits every
   * call (what `localharness run` needs); "deny" refuses them and keeps them
   * out of the catalogue. Ruled before the readonly fast-path.
   */
  browserPolicy: AdmissionPolicy;
  /** Shell identity; "auto" resolves per platform (PowerShell on Windows). */
  shell: ShellChoice;
  /** Register long-running process tools. Off by default to keep the model surface small. */
  backgroundProcesses: boolean;
  /** Expose the full LSP suite instead of the core navigation/editing surface. */
  extendedCodeIntelligence: boolean;
  /**
   * Whether terminal, MCP and CLI-LSP process launchers may use SSH/SCP/SFTP.
   * Default blocked: profiles must opt in explicitly.
   */
  sshPolicy: SshPolicy;
  /** How long run_command lets one command run before killing it. */
  commandTimeouts: CommandTimeoutsConfig;
}

/**
 * The model chooses a timeout per command, and it chooses without knowing how
 * long this project's build takes: in one recorded run an Angular build that needs
 * three to four minutes was killed at the 120 s the model had asked for, and
 * three builds cost twelve of a run's fifty-two minutes. The person who owns
 * the profile does know, so the profile is where it is said.
 */
export interface CommandTimeoutsConfig {
  /** Used when the model names no timeout. */
  defaultMs: number;
  /** The most the model may ask for. */
  maxMs: number;
  /**
   * Commands known to be slow, as text to look for in the command line
   * (matched without regard to case) and the least time a command containing
   * it is given — whatever the model asked for, and above `maxMs` if need be.
   */
  commands: Record<string, number>;
}

export interface EditingConfig {
  /** Per-profile cap for one read_file observation. */
  maxReadFileChars: number;
  /** One bounded retry after a provider rejects malformed tool-call JSON. */
  malformedToolCallRetries: number;
}

/** Launch description shared by every stdio child-process integration. */
export interface StdioServerConfig {
  /** Executable (or shell command line head when `shell` is true). */
  command: string;
  args: string[];
  /** Extra environment entries layered over the host environment. */
  env?: Record<string, string>;
  /** Needed on Windows for .cmd/.bat launchers such as npx. */
  shell?: boolean;
  /** Per-call budget, milliseconds. */
  timeoutMs?: number;
}

/** Launch description for one configured MCP stdio server. */
export type McpServerConfig = StdioServerConfig;

export interface McpConfig {
  /** Server name -> launch description. Names become tool-name prefixes. */
  servers: Record<string, McpServerConfig>;
}

/** One language server for the CLI's stdio LSP bridge. */
export interface LspServerConfig extends StdioServerConfig {
  /** File extensions (with dot) this server answers for, lowercase. */
  extensions: string[];
}

/**
 * CLI-only section: the VS Code extension keeps using the editor's own
 * language providers, which see live buffers and need no extra process.
 */
export interface LspConfig {
  servers: Record<string, LspServerConfig>;
}

export interface WebFetchConfig {
  /** Hard ceiling on the bytes read from one response. */
  maxBytes: number;
  /** Per-request budget, redirects included. */
  timeoutMs: number;
  /** Redirect hops followed before the fetch fails. */
  maxRedirects: number;
}

/**
 * Limits for the web tools, not their switch: there is none. `web_search` and
 * `web_fetch` are always offered and need no approval — this is a personal
 * assistant, and looking something up when asked is what it is for. A profile
 * that leaves this section out gets the defaults.
 */
export interface WebConfig {
  fetch: WebFetchConfig;
  /**
   * Allow requests to loopback, link-local and RFC1918 addresses. Default
   * false. Enabling it re-opens the SSRF surface deliberately, for users who
   * genuinely need to read an intranet page.
   */
  allowPrivateNetwork: boolean;
}

/**
 * The `browser:` section: model-driven tests in a local Chromium (Chrome or
 * Edge) the host launches over a CDP pipe. Opt-in like artifacts: a profile
 * without it offers no browser tool and adds nothing to the prompt.
 *
 * Every field is resolved at validation, so the tools read one value and
 * never repeat a default.
 */
export interface BrowserConfig {
  /** Absolute path (or `~/…`) of the browser; absent: searched per platform. */
  executable?: string;
  /** Run without a window. Default true. */
  headless: boolean;
  /**
   * Origins the browser may reach: `"loopback"` (localhost, 127.0.0.1, [::1],
   * any port) or an absolute http(s) origin with no credentials, path or
   * query. Default `["loopback"]`.
   */
  allowedOrigins: string[];
  /** Dotenv file of test credentials, outside the workspace, mode 0600. */
  secretsFile?: string;
  /** Let `browser_type text=` fill a password field. Default false. */
  allowLiteralPasswords: boolean;
  /** Accept invalid certificates, only for the allowed origins. Default false. */
  ignoreHttpsErrors: boolean;
  /** Workspace-relative folder for reports and screenshots. Default `artifacts/browser`. */
  outputDir: string;
  /** Default size of a snapshot, in characters. Default 6,000. */
  snapshotMaxChars: number;
  /** Quiet network time that ends the wait after an action. Default 300 ms. */
  settleMs: number;
  /** Longest wait after an action. Default 3,000 ms. */
  settleMaxMs: number;
  /** Idle time after which the browser is closed. Default 600,000 ms. */
  idleCloseMs: number;
  /** Project CSS selectors of clickable elements with no role. Default none. */
  extraInteractive: string[];
}

/**
 * Publishing of self-sufficient HTML artifacts (reports, tables, charts,
 * small pages) out of the workspace into one host-owned folder a read-only
 * server can present to the user's browser — including over Tailscale.
 *
 * Opt-in like memory: a profile without the section offers no artifact tool
 * and no server. `enabled` is required in a present section so a shared YAML
 * anchor can switch it off.
 */
export interface ArtifactsConfig {
  /**
   * Where published artifacts and their index.json live. Absolute, or
   * `~/…` resolved against the invoking user's home. Absent: the default
   * `~/.localharness/artifacts`.
   */
  directory?: string;
  /**
   * The ONE address the read-only server binds, e.g. the machine's Tailscale
   * address. The wildcard addresses 0.0.0.0 and :: are refused at validation:
   * a page server that listened on every interface would publish the
   * artifacts to the whole LAN. Absent: loopback (127.0.0.1), so the pages
   * open in a browser of the same machine; name the Tailscale address to
   * open them from the phone or from a remote VS Code.
   */
  serverHost?: string;
  /** Port of the read-only server. Absent: 8087. */
  serverPort?: number;
  /**
   * Copy every publish to a hub on another machine, so the address a user
   * opens outlives this host. Absent: publishes stay local to this machine and
   * the address is this host's own server.
   *
   * With it, the tool does NOT start the local server — the copy on disk is
   * still written (the previews read it), only the listener is skipped.
   */
  hub?: ArtifactHubConfig;
}

/**
 * The `artifacts.hub` subsection: one hub, one token, one address to open.
 *
 * The push is a copy and never the publication: a hub that is offline, full or
 * gone leaves the local artifact and the chat untouched, and says so.
 */
export interface ArtifactHubConfig {
  /**
   * The hub's ingest route, e.g. `https://chat.example.org/api/published`.
   * Absolute http(s), no credentials, no query, no fragment.
   */
  url: string;
  /**
   * File holding the hub's push token: private to its owner (0600), never the
   * command line, where `ps` and shell history would keep it.
   */
  tokenFile: string;
  /**
   * Base of the address a published artifact is opened at, without a trailing
   * slash. Absent: the `url`'s origin plus `/a`.
   */
  publicBaseUrl: string;
}

export interface AgentConfig extends LoopBudgetConfig {
  /**
   * Provider-only reasoning-history epochs. Absent by default: the canonical
   * transcript is never rewritten, and profiles must opt in explicitly while
   * benchmark evidence is still being collected.
   */
  contextEpoch?: ContextEpochPolicy;
  /**
   * Continue in a fresh context near the window limit (agent.contextHandoff).
   * Absent unless the profile enables it: the conversation the model sees is
   * replaced, which is the profile owner's decision to make.
   */
  contextHandoff?: ContextHandoffPolicy;
  /**
   * Deterministic tool-catalog routing (P1A). Absent when the profile leaves
   * it out or sets `enabled: false`; present only when enabled, carrying the
   * required non-empty `include` allowlist. Presence narrows only the
   * provider-visible schema — the host registry and execution policies keep
   * the full catalog.
   */
  toolRouting?: ToolRoutingPolicy;
  /**
   * First-emission compaction of heavy tool observations (P2). Absent when the
   * profile leaves it out or sets `enabled: false`; present only when enabled,
   * carrying the required per-tool byte budgets. It narrows what the provider
   * receives the first time — the transcript keeps the complete outcome and no
   * already-sent message is ever rewritten.
   */
  observationProjection?: ObservationProjectionPolicy;
  /**
   * Anti-thrashing ceilings (P3). Absent unless the profile arms at least one:
   * 30 measured benchmark runs found no threshold that separates persistence
   * that succeeds from persistence that does not, so there is no default.
   */
  stagnation?: StagnationLimits;
  /**
   * Progress checkpoint for long read-only runs (agent.progressNudge). Absent
   * unless the profile arms it, for the reason orchestration.ts gives: a long
   * analysis reads many files by construction, and the count alone never
   * separated a sterile loop from real work. A profile that knows its turns
   * are analyses can still ask to be told "deliver your findings now".
   */
  progressNudge?: ProgressNudgePolicy;
  /**
   * The share of the context window one tool result may take, 0 to 0.5
   * (default 0.2; 0 turns it off). A result larger than that enters the
   * conversation with its head and tail and a note on how to get the rest,
   * and `read_file` reads at most that much at a time — see
   * core/turn/resultCap.ts for the session that asked for it. Per-tool
   * `observationProjection` budgets still apply first.
   */
  toolResultContextShare: number;
  /**
   * Ceiling on the DISTINCT tool calls one generation may request, applied
   * after exact duplicates are collapsed: a single response asking for two
   * hundred different files floods history and transcript before any
   * turn-level breaker gets a chance to charge them.
   */
  maxToolCallsPerGeneration: number;
  /**
   * Re-inject the host policy digest at the tail of every model request.
   *
   * DEFAULT FALSE. The digest was born for the sliding
   * window attention of Gemma 4, where rules placed at the head of a long
   * prompt lose influence while staying technically recoverable. Gemma left
   * the benchmark, and no model in the current fleet carries that
   * architectural premise.
   *
   * The A/B had already measured it as null (18 passes with, 18 without, over
   * 40 cases), but that is the weaker argument: with 40 cases an effect of a
   * few points would not be detectable, so "no measurable benefit" is not "no
   * benefit". The deciding argument is asymmetric: the cost is certain,
   * ~2,100 bytes on EVERY generation, and the return cannot be seen.
   *
   * It stays switchable: anyone serving a model with an aggressive sliding
   * window has the premise back, and then the spend makes sense.
   */
  reanchorPolicy: boolean;
  /**
   * Abort a generation whose text degenerates into a verbatim loop (see
   * degeneration.ts). The escape hatch exists for outputs that are
   * legitimately periodic for hundreds of chars — rare, but the user must
   * be able to opt out without patching the host.
   */
  textLoopGuard: boolean;
  /**
   * Fresh generations granted after the loop guard aborts one, counted in a
   * row: a generation that completes restores the full allowance. Zero ends
   * the turn on the first collapse, which is what every interactive host did
   * before the retry existed — eleven aborts across the field transcripts, every
   * one a genuine loop, and none recovered because no host armed the retry.
   * The benchmark has run with one since the start: of eleven tasks that
   * collapsed, eight turns went on to complete and six tasks passed.
   */
  degenerateOutputRetries: number;
  /**
   * Identical re-sends of a generation that failed for a reason a retry can
   * outlast: a refused or dropped connection, a stream Node's fetch abandoned
   * after five silent minutes, HTTP 429/502/503/504. Counted in a row, with a
   * 2 s, 8 s, 32 s back-off. One by default: before this setting a single
   * network blip ended the turn, mutations already verified included.
   */
  providerRetries: number;
  /** Host-driven LSP regression check after verified file mutations. */
  selfCorrection: SelfCorrectionConfig;
  /**
   * Cumulative prompt-token pressure for one turn. The warning is on by
   * default; the stop is off (stopTokens: 0) because a threshold measured on
   * one local engine is not a fact about another. Set stopTokens to a positive
   * number — 500000 is the bench-backed value — to re-arm it. See turn/cost.ts.
   */
  turnCost: TurnCostLimits;
}

export interface TranscriptsConfig {
  /**
   * Per-directory byte cap for the shared transcript and RunEventV1 stores;
   * the oldest files beyond it are deleted at host startup (the newest few
   * always survive in each store).
   * The built-in default is 256 MiB and a profile may choose another cap.
   */
  maxTotalBytes: number;
  /**
   * Record each generation's reasoning (`reasoning_content`) in the chat
   * transcript and the run contract. Off when absent: a profile opts in. The
   * record is masked with the secret rules, follows `storage` (recording and
   * encryption) like every other event, and never returns to the model.
   */
  reasoning?: boolean;
  /**
   * Ceiling on one generation's stored reasoning, UTF-8 bytes (default
   * 262144). A longer one keeps its head and tail, and the event says it was
   * cut. Valid only with `reasoning: true`.
   */
  reasoningMaxBytes?: number;
}

export interface StorageConfig {
  /**
   * Whether chats reach the disk: `on` writes every chat (today's behaviour),
   * `off` writes nothing until the user asks (`/record`), `ask` asks at the
   * first message of each chat.
   */
  recording: "off" | "on" | "ask";
  /**
   * `required` encrypts transcripts and run contracts (AES-256-GCM) and refuses
   * to write or read them in plain text; `off` writes plain JSONL.
   */
  encryption: "off" | "required";
  /** Environment variable holding the storage passphrase (never the value itself). */
  keyEnv?: string;
  /**
   * Hand each finished chat to a memory service (`POST /ingest/transcript`)
   * and keep its verified acknowledgement. Absent, or `enabled: false`, means
   * nothing leaves the machine and nothing is queued.
   */
  consolidate?: StorageConsolidateConfig;
}

/** `storage.consolidate`: the end-of-session delivery of a chat to a memory service. */
export interface StorageConsolidateConfig {
  /** The URL chats are posted to, `/ingest/transcript` included. */
  endpoint: string;
  /** File holding the bearer token (0600). Never the token itself. */
  tokenFile: string;
  /** When a chat is delivered; only `session-end` today. */
  when: "session-end";
  /** Mask credential-looking text before sending (default true). */
  redact: boolean;
  /**
   * Delete a transcript once its delivery was acknowledged and `keepDays`
   * have passed. Default false; this version never deletes, and says so when
   * it is set.
   */
  deleteAfterAck: boolean;
  /** Days a consolidated chat stays on disk (for /resume) before it may be deleted (default 14). */
  keepDays: number;
  /** How long one delivery may take, milliseconds (default 30000). */
  timeoutMs: number;
}

export interface LocalHarnessConfig {
  model: ModelConfig;
  agent: AgentConfig;
  tools: ToolsConfig;
  editing: EditingConfig;
  /** Absent means no MCP servers are launched and no MCP tool exists. */
  mcp?: McpConfig;
  /** Absent means the CLI runs without stdio language servers. */
  lsp?: LspConfig;
  /** Present in validated configs; optional only for backward-compatible callers. */
  web?: WebConfig;
  /** Present in validated configs; optional only for backward-compatible callers. */
  transcripts?: TranscriptsConfig;
  /** Absent means this profile offers no speech to text and no surface shows a microphone. */
  transcription?: TranscriptionConfig;
  /** Absent means this profile offers no text to speech and no surface reads an answer aloud. */
  speech?: SpeechConfig;
  /** Absent means this profile offers no image service and no surface has an image mode. */
  images?: ImagesConfig;
  /** Absent means no memory across sessions: no index, no memory tools. */
  memory?: MemoryConfig;
  /** Absent means no shared work history: nothing written, sent or injected. */
  history?: HistoryConfig;
  /** Absent means no artifact publishing: no tool, no server. */
  artifacts?: ArtifactsConfig;
  /** Absent means no browser tools and no browser prompt block. */
  browser?: BrowserConfig;
  /** Absent means no consultant and no consult_expert tool. */
  consult?: ConsultConfig;
  /** Absent means `dataClass: internal` with the defaults (see `privacyOf`). */
  privacy?: PrivacyConfig;
  /**
   * The union of `privacy.clientRoots` over every profile of the file, set by
   * `resolveProfile` when any profile declares one: a workspace inside one of
   * these folders is held to the `client` rules (see `privacyForWorkspace`).
   */
  clientRoots?: string[];
  /** Absent means no workers and no delegate_task tool. */
  delegate?: DelegateConfig;
  /** System prompt seeded as the first message of every chat. */
  systemMessage: string;
  /** Absent means every chat is recorded in plain JSONL, as before the section existed. */
  storage?: StorageConfig;
}

/**
 * The root-level `mirror:` section: where this machine sends a read-only copy
 * of the chats it runs (CLI and VS Code). The same four things the VS Code
 * settings `localharness.mirror.*` and the CLI flags `--mirror-*` name; those
 * stay as overrides.
 */
export interface MirrorConfig {
  /** The hub, `http://host:port` with an optional path prefix, no trailing slash. */
  url?: string;
  /** File holding the hub's mirror token (0600). Never the token itself. */
  tokenFile?: string;
  /** The label the hub shows for this machine. Absent: the host name. */
  host?: string;
  /** Mask credential-looking text in the copy. Absent: not written, read as off. */
  redact?: boolean;
}

/**
 * The root-level `remote:` section: a `localharness-web` host the VS Code chat
 * view uses instead of the local session. VS Code only: the CLI always runs
 * its session on this machine.
 */
export interface RemoteConfig {
  /** One origin: `http(s)://host[:port]`, no path, no credentials. */
  url: string;
}

/** `webHost.notifications`: phone notifications of `localharness-web`. */
export interface WebHostNotificationsConfig {
  vapidKeyFile?: string;
  vapidSubject?: string;
  webhook?: string;
}

/** `webHost.mirror`: the hub side of the mirror, what this host accepts. */
export interface WebHostMirrorConfig {
  tokenFile: string;
  retentionDays?: number;
  maxMb?: number;
}

/** `webHost.published`: the artifact hub `localharness-web` keeps for other machines. */
export interface WebHostPublishedConfig {
  tokenFile: string;
  baseUrl: string;
  directory?: string;
  retentionDays?: number;
  maxMb?: number;
}

/**
 * The root-level `webHost:` section: the options of `localharness-web`, one
 * key per command-line flag. A flag given on the command line wins over the
 * key. `--no-auth` has no key on purpose: a listener without a token is asked
 * for on the command line, every time.
 */
export interface WebHostConfig {
  host?: string;
  port?: number;
  allowedHosts?: string[];
  authTokenFile?: string;
  resumeLast?: boolean;
  notifications?: WebHostNotificationsConfig;
  mirror?: WebHostMirrorConfig;
  published?: WebHostPublishedConfig;
}

/**
 * The settings of the document that belong to the machine, not to a profile:
 * they hold whichever profile is active, and a profile switch does not change
 * them. Each is absent when the document does not write it.
 */
export interface HostSettings {
  mirror?: MirrorConfig;
  remote?: RemoteConfig;
  webHost?: WebHostConfig;
}

/** The profile a host selected, plus its fully validated configuration. */
export interface ResolvedProfile {
  /** Name of the profile that was selected. */
  name: string;
  config: LocalHarnessConfig;
  /**
   * Set when the name the document asked for did not exist and the first
   * defined profile was used instead. Renaming a profile without updating
   * `defaultProfile` is an ordinary edit, and it used to make every host
   * refuse to start; falling back keeps the tool usable, but the substitution
   * is reported rather than hidden — a host that shows the active profile can
   * say which name it could not honor.
   */
  fallbackFrom?: string;
  /**
   * The root-level machine settings (`mirror:`, `remote:`, `webHost:`), the
   * same for every profile. Absent when the document writes none of them.
   */
  hostSettings?: HostSettings;
}
