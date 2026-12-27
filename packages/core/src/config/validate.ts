/**
 * Validation of a raw, already parsed configuration document. Core parses no
 * YAML and touches no filesystem: a host reads ~/.localharness/config.yaml and
 * passes the plain object in.
 *
 * Two rules govern everything here. Unknown keys are hard errors, because a
 * typo such as `terminalPolciy` must fail at startup instead of silently
 * leaving a weaker policy in force. And validation happens before defaults are
 * merged, producing a detached object callers may retain without aliasing user
 * input.
 */

import {
  DEFAULT_CONFIG,
  DEFAULT_PROFILE_NAME,
  LEGACY_DEFAULT_PROFILE_NAME,
} from "./defaults.js";
import {
  ConfigError,
  optionalBoolean,
  optionalLiteral,
  optionalString,
  rejectUnknownKeys,
  section,
} from "./primitives.js";
import { IMAGES_KEYS, buildImages } from "./images.js";
import { CONSULT_KEYS, buildConsult } from "./consult.js";
import {
  PRIVACY_KEYS,
  buildPrivacy,
  checkClientWebPolicy,
  checkConsultPrivacy,
  privacyOf,
  workerAllowedForClient,
} from "./privacy.js";
import { DELEGATE_KEYS, buildDelegate } from "./delegate.js";
import { ARTIFACTS_KEYS, buildArtifacts } from "./artifacts.js";
import { BROWSER_KEYS, buildBrowser } from "./browser.js";
import { MEMORY_KEYS, buildMemory } from "./memory.js";
import { HISTORY_KEYS, buildHistory } from "./history.js";
import { validateLspServers, validateMcpServers } from "./servers.js";
import { SPEECH_KEYS, buildSpeech } from "./speech.js";
import {
  agentSection,
  CONTEXT_HANDOFF_KEYS,
  MODEL_KEYS,
  SELF_CORRECTION_KEYS,
  TURN_COST_KEYS,
  buildAgent,
  buildModel,
} from "./modelAgent.js";
import {
  COMMAND_TIMEOUTS_KEYS,
  EDITING_KEYS,
  SHELL_CHOICES,
  toolsSection,
  buildCommandTimeouts,
  buildEditing,
  buildPolicies,
  buildTranscripts,
  TRANSCRIPTS_KEYS,
  buildWeb,
} from "./toolsEditingWeb.js";
import { TRANSCRIPTION_KEYS, buildTranscription } from "./transcription.js";
import { STORAGE_KEYS, buildStorage } from "./storage.js";
import { HOST_SETTINGS_KEYS, validateHostSettings } from "./hostSettings.js";
import { stripRetiredKeys } from "./retired.js";
import type {
  LocalHarnessConfig,
  ResolvedProfile,
} from "./types.js";

const ROOT_KEYS = [
  "model",
  "agent",
  "tools",
  "editing",
  "mcp",
  "lsp",
  "web",
  "transcripts",
  "transcription",
  "speech",
  "images",
  "memory",
  "history",
  "consult",
  "privacy",
  "delegate",
  "artifacts",
  "browser",
  "systemMessage",
  "storage",
];
export function validateConfig(raw: unknown): LocalHarnessConfig {
  if (raw === undefined || raw === null) return structuredClone(DEFAULT_CONFIG);
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config root must be an object");
  }
  const root = raw as Record<string, unknown>;
  const { config: strippedRoot, retiredKeys } = stripRetiredKeys(root);
  const cleanedRoot = strippedRoot as Record<string, unknown>;
  rejectUnknownKeys(cleanedRoot, "config", ROOT_KEYS);

  // Sections are opened (and typo-checked) in document order, so a file with
  // several mistakes always reports the same one first.
  const model = section(cleanedRoot, "model", MODEL_KEYS);
  const agent = agentSection(cleanedRoot);
  const contextHandoff = section(
    agent,
    "contextHandoff",
    CONTEXT_HANDOFF_KEYS,
    "agent.contextHandoff",
  );
  const selfCorrection = section(
    agent,
    "selfCorrection",
    SELF_CORRECTION_KEYS,
    "agent.selfCorrection",
  );
  const turnCost = section(agent, "turnCost", TURN_COST_KEYS, "agent.turnCost");
  const editing = section(cleanedRoot, "editing", EDITING_KEYS);
  const transcripts = buildTranscripts(
    section(cleanedRoot, "transcripts", TRANSCRIPTS_KEYS),
    cleanedRoot.transcripts !== undefined,
  );
  // Opened even when absent, so a typo inside it fails whether or not the
  // profile means to offer a microphone.
  const transcription = buildTranscription(
    section(cleanedRoot, "transcription", TRANSCRIPTION_KEYS),
    cleanedRoot.transcription !== undefined,
  );
  // Opened even when absent, for the same reason and with the same effect: a
  // typo inside `speech:` fails whether or not the profile means to offer a
  // voice, and an empty section fails rather than silently muting the surface.
  const speech = buildSpeech(
    section(cleanedRoot, "speech", SPEECH_KEYS),
    cleanedRoot.speech !== undefined,
  );
  // Opened even when absent, like the two above: a typo inside `images:` fails
  // whether or not the profile means to offer an image mode, and an empty
  // section fails rather than silently taking the mode away.
  const images = buildImages(
    section(cleanedRoot, "images", IMAGES_KEYS),
    cleanedRoot.images !== undefined,
  );
  // Opened even when absent, like the services above.
  const memory = buildMemory(
    section(cleanedRoot, "memory", MEMORY_KEYS),
    cleanedRoot.memory !== undefined,
  );
  // Opened even when absent, like the services above.
  const history = buildHistory(
    section(cleanedRoot, "history", HISTORY_KEYS),
    cleanedRoot.history !== undefined,
  );
  // Opened even when absent, like the services above.
  const consult = buildConsult(
    section(cleanedRoot, "consult", CONSULT_KEYS),
    cleanedRoot.consult !== undefined,
  );
  // Opened even when absent: absence is `internal`, and the consultant is
  // checked against it before the profile can load.
  const privacy = buildPrivacy(
    section(cleanedRoot, "privacy", PRIVACY_KEYS),
    cleanedRoot.privacy !== undefined,
  );
  checkConsultPrivacy(consult, privacyOf({ ...(privacy ? { privacy } : {}) }));
  const delegate = buildDelegate(
    section(cleanedRoot, "delegate", DELEGATE_KEYS),
    cleanedRoot.delegate !== undefined,
  );
  // Opened even when absent, for the same reason: a typo inside `artifacts:`
  // fails whether or not the profile means to publish pages.
  const artifacts = buildArtifacts(
    section(cleanedRoot, "artifacts", ARTIFACTS_KEYS),
    cleanedRoot.artifacts !== undefined,
  );
  // Opened even when absent, like artifacts: a typo inside `browser:` fails
  // whether or not the profile means to drive a browser.
  const browser = buildBrowser(
    section(cleanedRoot, "browser", BROWSER_KEYS),
    cleanedRoot.browser !== undefined,
  );
  // Opened even when absent, like the services above.
  const storage = buildStorage(
    section(cleanedRoot, "storage", STORAGE_KEYS),
    cleanedRoot.storage !== undefined,
  );
  const tools = toolsSection(cleanedRoot);
  const policies = buildPolicies(tools);
  checkClientWebPolicy(policies.webPolicy, privacyOf({ ...(privacy ? { privacy } : {}) }));
  const commandTimeouts = buildCommandTimeouts(
    section(tools, "commandTimeouts", COMMAND_TIMEOUTS_KEYS, "tools.commandTimeouts"),
  );
  // Both sections are opened even when absent, so a misspelled key or a
  // scalar in their place fails whether or not servers are configured.
  const mcpSection = section(cleanedRoot, "mcp", ["servers"]);
  const mcpServers =
    cleanedRoot.mcp === undefined ? undefined : validateMcpServers(mcpSection);
  const lspSection = section(cleanedRoot, "lsp", ["servers"]);
  const lspServers =
    cleanedRoot.lsp === undefined ? undefined : validateLspServers(lspSection);
  const web = buildWeb(cleanedRoot);
  const shell =
    optionalLiteral(tools, "tools", "shell", SHELL_CHOICES) ??
    DEFAULT_CONFIG.tools.shell;
  const modelApiBase =
    optionalString(model, "model", "apiBase") ?? DEFAULT_CONFIG.model.apiBase;

  return {
    model: buildModel(model, modelApiBase),
    agent: buildAgent({
      agent,
      contextHandoff,
      selfCorrection,
      turnCost,
    }),
    editing: buildEditing(editing),
    tools: {
      ...policies,
      shell,
      backgroundProcesses:
        optionalBoolean(tools, "tools", "backgroundProcesses") ??
        DEFAULT_CONFIG.tools.backgroundProcesses,
      commandTimeouts,
    },
    ...(mcpServers === undefined ? {} : { mcp: { servers: mcpServers } }),
    ...(lspServers === undefined ? {} : { lsp: { servers: lspServers } }),
    web,
    ...(transcripts === undefined ? {} : { transcripts }),
    ...(transcription === undefined ? {} : { transcription }),
    ...(speech === undefined ? {} : { speech }),
    ...(images === undefined ? {} : { images }),
    ...(memory === undefined ? {} : { memory }),
    ...(history === undefined ? {} : { history }),
    ...(consult === undefined ? {} : { consult }),
    ...(privacy === undefined ? {} : { privacy }),
    ...(delegate === undefined ? {} : { delegate }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(browser === undefined ? {} : { browser }),
    systemMessage:
      optionalString(cleanedRoot, "config", "systemMessage") ??
      DEFAULT_CONFIG.systemMessage,
    ...(storage === undefined ? {} : { storage }),
    ...(retiredKeys.length > 0 ? { retiredKeys } : {}),
  };
}

/**
 * Validate a whole configuration document and return the selected profile.
 * Every profile is validated, not just the active one: a typo in a profile
 * that happens to be inactive today must still fail at startup, or switching
 * profiles later would surprise the user with a weaker policy.
 *
 * Selection order: explicit `profileName` (e.g. LOCALHARNESS_PROFILE), then the
 * document's `defaultProfile`, then "default". A missing document yields the
 * built-in defaults; requesting a named profile against a missing document is
 * an error, because the user expressed an expectation the host cannot honor.
 *
 * The same asymmetry governs a name that is missing from a document that does
 * define profiles: an explicit request fails, while a stale `defaultProfile`
 * or an absent "default" falls back to the first profile listed and reports it
 * in `fallbackFrom`. An implicit selection honors the pre-rename built-in name
 * "long64k" before that fallback, so configs written back then keep picking
 * the profile they picked before.
 */
export function resolveProfile(
  raw: unknown,
  profileName?: string,
): ResolvedProfile {
  if (raw === undefined || raw === null) {
    // The pre-rename built-in name is accepted here too: a host or shell
    // still exporting LOCALHARNESS_PROFILE=long64k gets the built-in defaults,
    // exactly as it did before the rename.
    if (profileName !== undefined && profileName !== DEFAULT_PROFILE_NAME
      && profileName !== LEGACY_DEFAULT_PROFILE_NAME) {
      throw new ConfigError(
        `profile "${profileName}" requested but no config file defines profiles`,
      );
    }
    return {
      name: DEFAULT_PROFILE_NAME,
      config: structuredClone(DEFAULT_CONFIG),
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config root must be an object");
  }
  const root = raw as Record<string, unknown>;
  const { config: strippedRoot, retiredKeys: rootRetiredKeys } = stripRetiredKeys(root);
  const cleanedRoot = strippedRoot as Record<string, unknown>;
  rejectUnknownKeys(cleanedRoot, "config", ["defaultProfile", "profiles", ...HOST_SETTINGS_KEYS]);
  // The machine settings are validated with every resolution, like the
  // inactive profiles: a typo in `mirror:` fails whichever profile is asked for.
  const hostSettings = validateHostSettings(cleanedRoot);
  const withHost = <T extends ResolvedProfile>(resolved: T): T =>
    hostSettings === undefined ? resolved : { ...resolved, hostSettings };

  const profiles = cleanedRoot.profiles;
  if (
    typeof profiles !== "object" ||
    profiles === null ||
    Array.isArray(profiles)
  ) {
    throw new ConfigError(
      `"profiles" must be an object mapping profile names to configs` +
        ` (e.g. profiles.${DEFAULT_PROFILE_NAME})`,
    );
  }
  const table = profiles as Record<string, unknown>;
  const names = Object.keys(table);
  if (names.length === 0) {
    throw new ConfigError(`"profiles" must define at least one profile`);
  }
  const validated = new Map<string, LocalHarnessConfig>();
  for (const name of names) {
    try {
      validated.set(name, validateConfig(table[name]));
    } catch (error) {
      const reason =
        error instanceof ConfigError ? error.message : String(error);
      throw new ConfigError(`profile "${name}": ${reason}`);
    }
  }
  if (rootRetiredKeys.length > 0) {
    for (const [name, config] of validated) {
      validated.set(name, {
        ...config,
        retiredKeys: [...new Set([...rootRetiredKeys, ...(config.retiredKeys ?? [])])],
      });
    }
  }

  // Rules across profiles: a client profile delegates only to workers on its
  // own endpoint, and `privacy.clientRoots` declared anywhere hold for all.
  for (const [name, config] of validated) {
    if (privacyOf(config).dataClass !== "client" || !config.delegate) continue;
    for (const worker of config.delegate.profiles) {
      const target = validated.get(worker);
      if (target && !workerAllowedForClient(config.model, target.model)) {
        throw new ConfigError(
          `profile "${name}": "delegate.profiles" names "${worker}", which runs on another endpoint or on the Anthropic API: with "privacy.dataClass: client" the worker would send the client's code there`,
        );
      }
    }
  }
  const clientRoots = [...new Set([...validated.values()].flatMap((config) => config.privacy?.clientRoots ?? []))];
  if (clientRoots.length > 0) {
    for (const [name, config] of validated) validated.set(name, { ...config, clientRoots });
  }

  // Validate defaultProfile even when an explicit override wins, so a
  // malformed document never passes just because of how it was invoked.
  const defaultProfile = optionalString(cleanedRoot, "config", "defaultProfile");
  const selected = profileName ?? defaultProfile ?? DEFAULT_PROFILE_NAME;
  const config = validated.get(selected);
  if (config !== undefined) return withHost({ name: selected, config });

  // An implicit selection of the built-in name honors its pre-rename form:
  // a document written while the default profile was called "long64k" keeps
  // selecting the profile it selected then. "default" itself wins whenever the
  // document defines both, and an explicit request is never substituted.
  if (profileName === undefined && defaultProfile === undefined) {
    const legacy = validated.get(LEGACY_DEFAULT_PROFILE_NAME);
    if (legacy !== undefined) {
      return withHost({ name: LEGACY_DEFAULT_PROFILE_NAME, config: legacy });
    }
  }

  // An EXPLICIT request for a name that does not exist stays an error: the
  // caller stated an expectation, and quietly running something else would
  // answer a question nobody asked. The implicit paths are different. Renaming
  // a profile and forgetting `defaultProfile` — or having no profile called
  // "default" at all — used to make every host refuse to start over a name
  // that only picks which of the listed profiles is first. There the document
  // itself is the evidence of what the user wanted: some profile, and these
  // are the ones they wrote.
  if (profileName !== undefined) {
    throw new ConfigError(
      `profile "${selected}" not found (available: ${names.join(", ")})`,
    );
  }
  const first = names[0]!;
  return withHost({
    name: first,
    config: validated.get(first)!,
    fallbackFrom: selected,
  });
}
