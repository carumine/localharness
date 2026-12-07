/**
 * The CLI's whole argument surface, parsed by hand.
 *
 * Flags and one optional positional: `localharness [workspace] [--profile <name>]`.
 * The parser is strict about flags — an unknown flag or a `--profile` without
 * a value stops startup instead of degrading to the default profile, because a
 * session silently run under the wrong profile is a session run under a policy
 * the user never chose.
 *
 * The first non-flag argument is treated as the workspace path (LOCALHARNESS_WORKSPACE).
 * This lets the user `cd` into a folder and type `localharness --profile local`
 * without setting any environment variable.
 *
 * Profile precedence is decided here and nowhere else: flag > LOCALHARNESS_PROFILE
 * > the document's `defaultProfile`. `cliEnv` expresses it by handing the
 * config loader an environment where the flag has already won.
 */

/** A wrong invocation, reported as usage text rather than a stack trace. */
export class CliUsageError extends Error {
  /** The command whose help follows the message; absent, the general help. */
  topic?: CliHelpTopic;

  constructor(message: string, topic?: CliHelpTopic) {
    super(message);
    this.name = "CliUsageError";
    if (topic !== undefined) this.topic = topic;
  }
}

/** `localharness transcript <validate|replay|export|reasoning>`: read-only, no session at all. */
export interface TranscriptOptions {
  command: "transcript";
  /**
   * export: an encrypted chat or run file back to plain JSONL on stdout.
   * reasoning: the model's reasoning paired with its actions, per generation.
   */
  subcommand: "validate" | "replay" | "export" | "reasoning";
  /** The JSONL file to read. */
  input: string;
  /**
   * replay: `jsonl` re-emits the events, `canonical` the stable form.
   * reasoning: `text` (default) for reading, `jsonl` for scripts.
   */
  format: "jsonl" | "canonical" | "text";
  /** validate only: treat a run that never finished as a failure. */
  requireFinished: boolean;
}

/** `localharness storage …`: the storage key and the encrypted files of this device. */
export interface StorageOptions {
  command: "storage";
  subcommand: "init" | "status" | "passwd" | "export-key" | "import-key" | "rotate" | "migrate";
  profile?: string;
  /** export-key: which key (default the active one). */
  kid?: string;
  /** import-key: make the imported key the one new files use. */
  activate: boolean;
  /** migrate: report only. */
  dryRun: boolean;
  /** migrate: delete each plain original once its encrypted copy reads back identical. */
  deletePlain: boolean;
}

export interface MemoryOptions {
  command: "memory";
  subcommand: "import" | "list" | "index";
  profile?: string;
  /** A store file named directly (import, list). */
  db?: string;
  /** import */
  directory?: string;
  global: boolean;
  kind?: "user" | "feedback" | "project" | "reference";
  /** import, list: the workspace whose scope is meant; default the current directory. */
  workspace?: string;
}

export interface CliOptions {
  /** Omitted means the existing interactive session. */
  command?: "run" | "transcript" | "memory" | "storage";
  /** Set when command is "storage". */
  storageCommand?: StorageOptions;
  /** Set when command is "transcript". */
  transcriptCommand?: TranscriptOptions;
  /** Set when command is "memory". */
  memoryCommand?: MemoryOptions;
  /** Profile named by --profile; undefined leaves the environment untouched. */
  profile?: string;
  /** --help was asked for: print usage and exit successfully. */
  help: boolean;
  /** --version: print the version and build id and exit. */
  version?: boolean;
  /** `localharness <command> --help`: that command's help instead of the general one. */
  helpTopic?: CliHelpTopic;
  /** First non-flag positional argument: workspace path. */
  workspace?: string;
  /** Headless prompt file, or '-' for stdin. */
  input?: string;
  format?: "jsonl";
  transcript?: string;
  artifacts?: string;
  timeoutMs?: number;
  /** --record / --no-record: recording for this session only, over the profile. */
  record?: boolean;
  /** --mirror-to: hub that gets a read-only copy of this session's chats. */
  mirrorTo?: string;
  /** --mirror-token-file: the file holding the hub's mirror token. */
  mirrorTokenFile?: string;
  /** --mirror-host: the label the hub shows for this machine. */
  mirrorHost?: string;
  /** --mirror-redact: mask credentials in the copy, not in the transcript. */
  mirrorRedact?: boolean;
  /**
   * --no-mirror: start this session without a copy, whatever config.yaml or the
   * environment says. `/mirror on` still offers their hub and token file.
   */
  noMirror?: boolean;
  /** --lsp-doctor: check the profile's language servers and exit, no session. */
  lspDoctor?: boolean;
}

export const CLI_USAGE = `localharness — chat and tool loop against an OpenAI-compatible model endpoint

Usage
  localharness [workspace] [--profile <name>] [--record | --no-record]
  localharness [workspace] [--profile <name>] --lsp-doctor
  localharness run --input <file|-> --format jsonl [--profile <name>] [...]
  localharness transcript validate|replay|export|reasoning --input <file> [...]
  localharness storage init|status|passwd|rotate|export-key|import-key|migrate
  localharness memory import|list|index [...]
  localharness <run|transcript|storage|memory> --help

Start and profile
  workspace             Directory the session works in. Default:
                        LOCALHARNESS_WORKSPACE, else the current directory.
  --profile <name>      Profile of the configuration file
                        (~/.localharness/config.yaml, or LOCALHARNESS_CONFIG).
                        Precedence: --profile, then LOCALHARNESS_PROFILE, then
                        the file's defaultProfile. An unknown name stops
                        startup; a missing file means the built-in defaults.
                        Also --profile=<name>.

Model
  The endpoint, model and key come from the profile's model: section.
  LOCALHARNESS_API_BASE replaces model.apiBase for this session (dropped at a
  /profile switch); LOCALHARNESS_API_KEY is the key when the profile sets no
  model.apiKeyEnv. In a session, /profile <name> switches model and keeps the
  conversation.

Permissions
  No flag loosens them: the profile's tools: section decides (fileWritesPolicy,
  terminalPolicy, mcpPolicy, delegationPolicy: ask, allow or deny; sshPolicy:
  blocked or allow). In a session, /permissions and /ssh change them for one
  chat: a deny in the profile holds under every mode, /ssh allow admits SSH
  even where the profile blocks it, and /new, /resume <id> and /profile <name>
  go back to the profile. Workers (delegate_task, consult_expert) never get
  SSH. A localharness.policy.yaml in the workspace can only make them
  stricter. In run, approvals fail closed.

Memory and history
  The profile's memory: section gives the session a memory and, with
  memory.codeIndex, a code index; \`localharness memory\` manages them from the
  terminal and /memory reads them in a chat. The history: section writes short
  entries of the work when the session exits, at /new, /resume <id> and at a
  compaction; share: false (the default) keeps them in the chat file.

Recording and encryption
  --record, --no-record Write this session's chats to disk, or not, whatever
                        the profile's storage.recording says (on, off or ask).
                        The same as LOCALHARNESS_RECORDING=on|off. A workspace
                        policy that forbids recording still wins; /record
                        changes it during a chat.
  With storage.encryption: required, chats, run files, the memory and the code
  index are encrypted, and nothing is written while the key is locked; the
  passphrase comes from the variable named in storage.keyEnv, else from the
  terminal. \`localharness storage\` manages the key; \`localharness transcript
  export\` decrypts one file.

Watching a chat from another device
  --mirror-to <url>     Push a copy of this session's chats to a
                        LocalHarness web host (the hub), so another device can
                        watch them: http://192.0.2.20:8080. That device can
                        leave text, which waits under /mirror inbox and is
                        never sent by itself. Off unless set.
                        The hub must have been started with
                        --mirror-token-file holding the same token.
  --mirror-token-file <path>
                        The token, from a file and never from the command line,
                        where ps and the shell history would keep it. Mode 600.
  --mirror-host <name>  The label the hub shows for this machine (default the
                        host name).
  --mirror-redact       Mask credentials in the copy before they leave. The
                        transcript on this machine keeps what actually
                        happened. Off by default.
  --no-mirror           Start without a copy, whatever config.yaml or the
                        environment says; /mirror on can still start one.
  All four can also be written once in the mirror: section of config.yaml
  (url, tokenFile, host, redact). Precedence: these options, then the
  LOCALHARNESS_MIRROR_* variables, then config.yaml; /status says which one
  the running copy came from.
  The copy follows the recording: a chat held back from disk with --no-record
  or /record off is held back from the hub too, and a discarded chat deletes its
  copy. Nothing on the hub can steer this session: approvals, /stop and every
  tool stay here.

Diagnostics
  --help, -h            Print this help and exit. After run, transcript,
                        storage or memory: that command's help.
  --version             Print the version and the build id, and exit.
  --lsp-doctor          Start each language server of the profile's lsp:
                        section once and exit: executable found, initialize
                        within 15 s, main capabilities, shutdown, error.
                        Exit 0 when every server started, 1 otherwise. No
                        session, no model. Not with run.
  LOCALHARNESS_VERBOSE=1 starts with raw tool output and generation metrics
  (/verbose toggles it). In a session, /status shows the state and
  /diagnostics prints the redacted support report.

Environment
  LOCALHARNESS_CONFIG     configuration file (~/.localharness/config.yaml)
  LOCALHARNESS_PROFILE    profile when --profile is absent
  LOCALHARNESS_API_BASE   endpoint over model.apiBase, for this session
  LOCALHARNESS_API_KEY    model key when the profile sets no model.apiKeyEnv
  LOCALHARNESS_WORKSPACE  workspace when the positional is absent
  LOCALHARNESS_VERBOSE    1: detailed interactive output
  LOCALHARNESS_RECORDING  on, off or ask: recording over the profile
  LOCALHARNESS_MIRROR_URL  hub of a read-only copy, as --mirror-to
  LOCALHARNESS_MIRROR_TOKEN_FILE
                          the hub's token file, as --mirror-token-file
  LOCALHARNESS_MIRROR_HOST  the label the hub shows, as --mirror-host
  LOCALHARNESS_MIRROR_REDACT  on: mask credentials in the copy
  LOCALHARNESS_REASONING_REPLAY
                          0: do not keep the exact reasoning a reopened chat
                          needs to reuse the model's cache
  NO_COLOR                any value: no colours
  A variable holding a secret should have KEY, SECRET, TOKEN or PASSWORD in its
  name: the host removes such variables from the commands the model runs.

Every tool process runs host-filtered: policy, path confinement to the
workspace and bounded output apply, with no operating-system boundary behind
them. Commands run with the permissions of the LocalHarness process.

Examples
  localharness                               session in the current directory
  localharness ~/src/app --profile local     another workspace and profile
  localharness --no-record                   nothing written to disk
  echo "Fix the failing test" | localharness run --input - --format jsonl

During a session, /help lists the commands and /help <command> explains one.`;

export const RUN_USAGE = `localharness run — one non-interactive turn, RunEventV1 JSONL on stdout

Usage
  localharness run --input <file|-> --format jsonl [--profile <name>]
                   [--transcript <path>] [--artifacts <dir>]
                   [--timeout-ms <n>] [--record | --no-record]

Options
  --input <file|->      The prompt: a text file, or - to read it from stdin.
                        Required.
  --format jsonl        The output format; jsonl is the only one. Required.
  --profile <name>      Profile, as for the session (default:
                        LOCALHARNESS_PROFILE, then defaultProfile).
  --transcript <path>   Write the run file there, whatever the recording
                        setting says. A path that already exists stops the run:
                        a transcript holds one run. Without it the run is
                        written only when recording is on.
  --artifacts <dir>     Also write <runId>.manifest.json there: version, build,
                        profile, redacted endpoint, timings and memory peak.
  --timeout-ms <n>      Cancel the run after n milliseconds (exit 12).
                        Default: no limit.
  --record, --no-record Recording for this run, over the profile.
  --mirror-to and the other mirror options are refused here: a run writes a run
  contract, not a chat transcript, and the mirror copies transcripts. Watch an
  interactive session instead.
  --help, -h            Print this help.

The workspace is LOCALHARNESS_WORKSPACE or the current directory. Approval
requests fail closed: a tool the profile sets to ask is denied, so give the
profile allow for what the run must do. stdout is machine output; diagnostics
go to stderr. With storage.encryption: required the key comes only from
storage.keyEnv.

Exit codes
  0   succeeded
  10  denied by policy
  11  cancelled
  12  timed out
  13  provider or context failure
  14  tool or turn failure: a command exited non-zero, a test was red
  15  unverified mutation, failed rollback or unresolved warning: a tool
      promised to change paths and could not confirm it; suspect the workspace
  17  internal error

Examples
  localharness run --profile local --input task.txt --format jsonl > run.jsonl
  echo "Run the tests" | localharness run --input - --format jsonl \\
      --transcript run.jsonl --timeout-ms 600000`;

export const TRANSCRIPT_USAGE = `localharness transcript — read a chat or run file; never calls a model or tool

Usage
  localharness transcript validate --input <file> [--require-finished]
  localharness transcript replay --input <file> [--format jsonl|canonical]
  localharness transcript export --input <file>
  localharness transcript reasoning --input <file> [--format text|jsonl]

Subcommands
  validate    Check schema and lifecycle. Exit 0 valid, 1 invalid,
              2 unreadable. A file with no run_finished is reported as crash
              evidence, not rejected, unless --require-finished.
  replay      Re-emit the events: jsonl as written, canonical in the stable
              form (--format, default jsonl).
  export      Decrypt one encrypted chat or run file to plain JSONL on stdout,
              as an explicit act; needs the storage key.
  reasoning   The model's reasoning next to its answer and tool calls (with
              their results), generation by generation, from a chat
              transcript or a run file (--format text, default, or jsonl).
              Reasoning is recorded only by a profile with
              transcripts.reasoning: true.

Options
  --input <file>        The JSONL file. Required.
  --require-finished    validate only: a run that never finished is invalid.
  --format jsonl|canonical
                        replay only.
  --format text|jsonl   reasoning only.
  --help, -h            Print this help.

Examples
  localharness transcript validate --input run.jsonl --require-finished
  localharness transcript reasoning --input run.jsonl --format jsonl > s.jsonl
  localharness transcript export \\
      --input ~/.localharness/transcripts/<file>.jsonl > plain.jsonl`;

export const STORAGE_USAGE = `localharness storage — this device's storage key and its encrypted files

Usage
  localharness storage init|status|passwd|rotate [--profile <name>]
  localharness storage export-key [--kid <id>] [--profile <name>]
  localharness storage import-key [--activate] [--profile <name>]
  localharness storage migrate [--dry-run | --delete-plain] [--profile <name>]

Subcommands
  init        Create the device key in ~/.localharness/keyring.json (mode
              0600), wrapped by a passphrase asked twice, and show the
              recovery key once. Without passphrase and recovery key the
              encrypted data is lost, by design.
  status      The keyring, the profile's recording and encryption, and how
              many chats and run files are encrypted or plain.
  passwd      Change the passphrase; the data is not rewritten.
  rotate      Start a new active key; older keys keep reading older files.
  export-key  Print a key in recovery form, to move it to another device
              (--kid <id>: which key; default the active one).
  import-key  Add a key given in recovery form (--activate: new files use it).
  migrate     Encrypt the plain chats and run files already on disk: each copy
              is written beside the original, read back and compared by
              SHA-256. --dry-run only reports; --delete-plain also deletes
              each plain original once its copy reads back identical.
              Deleting does not scrub SSD blocks or backups.

Options
  --profile <name>      Profile whose storage: section applies.
  --help, -h            Print this help.

Passphrases come from the variable named in the profile's storage.keyEnv,
otherwise from the terminal without echo. Nothing here prints one.

Examples
  localharness storage init
  localharness storage migrate --dry-run
  localharness storage status --profile client-code`;

export const MEMORY_USAGE = `localharness memory — this machine's memory and code index

Usage
  localharness memory import <dir> [--global] [--kind <kind>]
                      [--workspace <dir>] [--db <file>] [--profile <name>]
  localharness memory list [--workspace <dir>] [--db <file>] [--profile <name>]
  localharness memory index [--workspace <dir>] [--profile <name>]

Subcommands
  import      Load Markdown memories with a front matter (name, description,
              metadata.type; Claude Code's format) from <dir>. Saved for the
              workspace, or for every workspace with --global.
  list        Print the memory index of a workspace: its memories plus the
              global ones.
  index       Build or refresh the workspace's code index (memory.codeIndex)
              and print what it holds.

Options
  --workspace <dir>     The workspace meant. Default: LOCALHARNESS_WORKSPACE,
                        else the current directory.
  --global              import only: save as global memories.
  --kind <kind>         import only: user, feedback, project or reference,
                        for files that do not say.
  --db <file>           Use this store file instead of the profile's.
  --profile <name>      Profile whose memory: section applies.
  --help, -h            Print this help.

The store is the profile's memory: section, as in a session; a profile
without it needs --db. An encrypted profile whose key cannot be unlocked
stops the command rather than writing in plain text.

Examples
  localharness memory import ~/notes/memories --kind project
  localharness memory list --workspace ~/src/app
  localharness memory index`;

/** The commands with a help of their own: `localharness <command> --help`. */
export type CliHelpTopic = "run" | "transcript" | "storage" | "memory";

/** The help of a command, or the general one. */
export function cliUsage(topic?: CliHelpTopic): string {
  switch (topic) {
    case "run":
      return RUN_USAGE;
    case "transcript":
      return TRANSCRIPT_USAGE;
    case "storage":
      return STORAGE_USAGE;
    case "memory":
      return MEMORY_USAGE;
    default:
      return CLI_USAGE;
  }
}

/**
 * `localharness transcript …` is parsed on its own.
 *
 * It shares two flag names with `run` (`--input`, `--format`) but not their
 * meaning, and `run` already owns a `--transcript` flag. Keeping the two
 * surfaces apart is what stops `--format canonical` from becoming quietly
 * valid for a run that can only emit jsonl.
 */
function parseTranscriptOptions(args: readonly string[]): TranscriptOptions {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || subcommand.startsWith("-")) {
    throw new CliUsageError("transcript requires a subcommand: validate, replay, export or reasoning");
  }
  if (subcommand !== "validate" && subcommand !== "replay" && subcommand !== "export" && subcommand !== "reasoning") {
    throw new CliUsageError(
      `transcript takes validate, replay, export or reasoning, not ${JSON.stringify(subcommand)}`,
    );
  }
  let input: string | undefined;
  let format: TranscriptOptions["format"] | undefined;
  let requireFinished = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    const inline = arg.indexOf("=");
    const name = inline === -1 ? arg : arg.slice(0, inline);
    const attached = inline === -1 ? undefined : arg.slice(inline + 1).trim();
    const take = (): string => {
      if (attached !== undefined) {
        if (attached === "") throw new CliUsageError(`${name} requires a value`);
        return attached;
      }
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("-")) throw new CliUsageError(`${name} requires a value`);
      index += 1;
      return value;
    };
    if (name === "--input") {
      input = take();
      continue;
    }
    if (name === "--format") {
      const value = take();
      if (subcommand === "reasoning") {
        if (value !== "text" && value !== "jsonl") {
          throw new CliUsageError("--format accepts text or jsonl with transcript reasoning");
        }
        format = value;
        continue;
      }
      if (value !== "jsonl" && value !== "canonical") {
        throw new CliUsageError("--format accepts jsonl or canonical");
      }
      if (subcommand !== "replay") {
        throw new CliUsageError("--format is valid only with transcript replay or reasoning");
      }
      format = value;
      continue;
    }
    if (name === "--require-finished" && attached === undefined) {
      if (subcommand !== "validate") {
        throw new CliUsageError("--require-finished is valid only with transcript validate");
      }
      requireFinished = true;
      continue;
    }
    throw new CliUsageError(`unknown option ${name} for transcript ${subcommand}`);
  }
  if (input === undefined) throw new CliUsageError(`transcript ${subcommand} requires --input <path>`);
  return {
    command: "transcript",
    subcommand,
    input,
    format: format ?? (subcommand === "reasoning" ? "text" : "jsonl"),
    requireFinished,
  };
}

/** Parse the bounded flag surface; every other argument is an error. */
const MEMORY_KINDS = ["user", "feedback", "project", "reference"] as const;

function parseMemoryOptions(args: readonly string[]): MemoryOptions {
  const [subcommand, ...rest] = args;
  if (subcommand !== "import" && subcommand !== "list" && subcommand !== "index") {
    throw new CliUsageError("memory takes import, list or index");
  }
  const options: MemoryOptions = { command: "memory", subcommand, global: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (!arg.startsWith("-")) {
      if (subcommand === "import" && options.directory === undefined) {
        options.directory = arg;
        continue;
      }
      throw new CliUsageError(`unexpected argument ${JSON.stringify(arg)} for memory ${subcommand}`);
    }
    const inline = arg.indexOf("=");
    const name = inline === -1 ? arg : arg.slice(0, inline);
    const attached = inline === -1 ? undefined : arg.slice(inline + 1).trim();
    const take = (): string => {
      if (attached !== undefined) {
        if (attached === "") throw new CliUsageError(`${name} requires a value`);
        return attached;
      }
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("-")) throw new CliUsageError(`${name} requires a value`);
      index += 1;
      return value;
    };
    switch (name) {
      case "--profile":
        options.profile = take();
        break;
      case "--db":
        options.db = take();
        break;
      case "--workspace":
        options.workspace = take();
        break;
      case "--global":
        if (subcommand !== "import" || attached !== undefined) throw new CliUsageError("--global is valid only with memory import");
        options.global = true;
        break;
      case "--kind": {
        if (subcommand !== "import") throw new CliUsageError("--kind is valid only with memory import");
        const kind = take();
        if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
          throw new CliUsageError(`--kind accepts ${MEMORY_KINDS.join(", ")}`);
        }
        options.kind = kind as MemoryOptions["kind"];
        break;
      }
      default:
        throw new CliUsageError(`unknown option ${name} for memory ${subcommand}`);
    }
  }
  if (subcommand === "import" && options.directory === undefined) {
    throw new CliUsageError("memory import requires a directory");
  }
  return options;
}

const STORAGE_SUBCOMMANDS = ["init", "status", "passwd", "export-key", "import-key", "rotate", "migrate"] as const;

function parseStorageOptions(args: readonly string[]): StorageOptions {
  const [subcommand, ...rest] = args;
  if (!(STORAGE_SUBCOMMANDS as readonly string[]).includes(subcommand ?? "")) {
    throw new CliUsageError(`storage takes ${STORAGE_SUBCOMMANDS.join(", ")}`);
  }
  const options: StorageOptions = {
    command: "storage",
    subcommand: subcommand as StorageOptions["subcommand"],
    activate: false,
    dryRun: false,
    deletePlain: false,
  };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    const value = (): string => {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("-")) throw new CliUsageError(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--profile") options.profile = value();
    else if (arg === "--kid" && subcommand === "export-key") options.kid = value();
    else if (arg === "--activate" && subcommand === "import-key") options.activate = true;
    else if (arg === "--dry-run" && subcommand === "migrate") options.dryRun = true;
    else if (arg === "--delete-plain" && subcommand === "migrate") options.deletePlain = true;
    else throw new CliUsageError(`unknown option ${arg} for storage ${subcommand}`);
  }
  if (options.dryRun && options.deletePlain) {
    throw new CliUsageError("--dry-run and --delete-plain exclude each other");
  }
  return options;
}

const isHelpFlag = (arg: string): boolean => arg === "--help" || arg === "-h";

/** Rethrow a usage error with the command whose help belongs under it. */
function withTopic<T>(topic: CliHelpTopic, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof CliUsageError && error.topic === undefined) throw new CliUsageError(error.message, topic);
    throw error;
  }
}

/** The mirror flags, in either spelling: `--mirror-to x` or `--mirror-to=x`. */
const MIRROR_FLAGS = ["--mirror-to", "--mirror-token-file", "--mirror-host", "--mirror-redact", "--no-mirror"];

function mirrorFlagOf(arg: string): string | undefined {
  return MIRROR_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`));
}

export function parseCliOptions(args: readonly string[]): CliOptions {
  // Transcript and memory own a positional subcommand, so route them before
  // the interactive workspace positional can claim the word.
  const first = args[0];
  if (first === "storage" || first === "memory" || first === "transcript") {
    // `localharness storage --help`, or `--help` anywhere after it: that
    // command's help, before its strict parser refuses the flag.
    if (args.slice(1).some(isHelpFlag)) return { help: true, helpTopic: first };
  }
  if (first === "storage") {
    const storageCommand = withTopic("storage", () => parseStorageOptions(args.slice(1)));
    return { help: false, command: "storage", storageCommand };
  }
  if (first === "memory") {
    const memoryCommand = withTopic("memory", () => parseMemoryOptions(args.slice(1)));
    return { help: false, command: "memory", memoryCommand };
  }
  if (first === "transcript") {
    const transcriptCommand = withTopic("transcript", () => parseTranscriptOptions(args.slice(1)));
    return { help: false, command: "transcript", transcriptCommand };
  }
  if (args.includes("run")) return withTopic("run", () => parseSessionOrRun(args));
  return parseSessionOrRun(args);
}

function parseSessionOrRun(args: readonly string[]): CliOptions {
  let command: "run" | undefined;
  let workspace: string | undefined;
  let profile: string | undefined;
  let lspDoctor = false;
  let input: string | undefined;
  let format: "jsonl" | undefined;
  let transcript: string | undefined;
  let artifacts: string | undefined;
  let timeoutMs: number | undefined;
  let record: boolean | undefined;
  let mirrorTo: string | undefined;
  let mirrorTokenFile: string | undefined;
  let mirrorHost: string | undefined;
  let mirrorRedact = false;
  let noMirror = false;
  /** The value of one of the three mirror options that take one, in either spelling. */
  const mirrorValue = (name: string, value: string | undefined): string => {
    if (value === undefined || value.trim() === "") throw new CliUsageError(`${name} requires a value`);
    return value.trim();
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (isHelpFlag(arg)) return args.includes("run") ? { help: true, helpTopic: "run" } : { help: true };
    if (arg === "--version") return { help: false, version: true };
    if (arg === "--record" || arg === "--no-record") {
      const value = arg === "--record";
      if (record !== undefined && record !== value) {
        throw new CliUsageError("--record and --no-record exclude each other");
      }
      record = value;
      continue;
    }
    if (mirrorFlagOf(arg) !== undefined) {
      const separator = arg.indexOf("=");
      const name = separator === -1 ? arg : arg.slice(0, separator);
      // A run writes a run contract, not a chat transcript, so there is nothing
      // here for a mirror to copy. Refusing beats accepting and doing nothing.
      if (command === "run") {
        throw new CliUsageError(
          `${name} is valid only for an interactive session: a run writes a run contract, not a chat transcript to mirror`,
        );
      }
      if (name === "--mirror-redact" || name === "--no-mirror") {
        if (separator !== -1) throw new CliUsageError(`${name} takes no value`);
        if (name === "--no-mirror") noMirror = true;
        else mirrorRedact = true;
        continue;
      }
      // A value may not start with a dash: `--mirror-to --mirror-token-file p`
      // is a typo for a missing URL, not a hub whose name begins with a dash.
      const value = separator === -1 ? args[index + 1] : arg.slice(separator + 1);
      if (separator === -1 && (value === undefined || value.startsWith("-"))) {
        throw new CliUsageError(`${name} requires a value`);
      }
      const taken = mirrorValue(name, value);
      if (name === "--mirror-to") mirrorTo = taken;
      else if (name === "--mirror-token-file") mirrorTokenFile = taken;
      else mirrorHost = taken;
      if (separator === -1) index += 1;
      continue;
    }
    if (arg === "run") {
      if (command !== undefined) throw new CliUsageError("run may be specified only once");
      if (workspace !== undefined) {
        throw new CliUsageError("run does not accept an interactive workspace argument");
      }
      command = "run";
      continue;
    }
    if (arg === "--lsp-doctor") {
      if (command !== undefined) throw new CliUsageError("--lsp-doctor cannot be used with run");
      lspDoctor = true;
      continue;
    }
    if (arg === "--profile") {
      const value = args[index + 1];
      // A missing value must not swallow the next flag: `--profile --help`
      // is a typo, not a profile named "--help".
      if (value === undefined || value.startsWith("-") || value.trim() === "") {
        throw new CliUsageError("--profile requires a profile name");
      }
      profile = value.trim();
      index += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length).trim();
      if (value === "") throw new CliUsageError("--profile requires a profile name");
      profile = value;
      continue;
    }
    if (arg === "--input") {
      const value = args[index + 1];
      // A bare "-" is the documented way to read the prompt from stdin, and
      // readPrompt has always handled it. The leading-dash guard that stops
      // `--input --format` from swallowing a flag was rejecting it too, so
      // the stdin form the help text advertises could never be invoked.
      if (command !== "run" || value === undefined || (value !== "-" && value.startsWith("-"))) {
        throw new CliUsageError("--input requires a path, or - to read the prompt from stdin");
      }
      input = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--input=")) {
      if (command !== "run") throw new CliUsageError("--input is valid only with run");
      const value = arg.slice("--input=".length).trim();
      if (value === "") throw new CliUsageError("--input requires a path");
      input = value;
      continue;
    }
    if (arg === "--format") {
      const value = args[index + 1];
      if (command !== "run" || value !== "jsonl") {
        throw new CliUsageError("--format currently accepts only jsonl in `localharness run`");
      }
      format = "jsonl";
      index += 1;
      continue;
    }
    if (arg.startsWith("--format=")) {
      if (command !== "run" || arg.slice("--format=".length) !== "jsonl") {
        throw new CliUsageError("--format currently accepts only jsonl in `localharness run`");
      }
      format = "jsonl";
      continue;
    }
    if (arg === "--transcript" || arg === "--artifacts" || arg === "--timeout-ms") {
      if (command !== "run") throw new CliUsageError(`${arg} is valid only with run`);
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) throw new CliUsageError(`${arg} requires a value`);
      if (arg === "--transcript") transcript = value;
      else if (arg === "--artifacts") artifacts = value;
      else {
        if (!/^\d+$/.test(value) || Number(value) <= 0) throw new CliUsageError("--timeout-ms must be a positive integer");
        timeoutMs = Number(value);
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--transcript=") || arg.startsWith("--artifacts=") || arg.startsWith("--timeout-ms=")) {
      if (command !== "run") throw new CliUsageError(`${arg.split("=")[0]} is valid only with run`);
      const separator = arg.indexOf("=");
      const name = arg.slice(0, separator);
      const value = arg.slice(separator + 1).trim();
      if (value === "") throw new CliUsageError(`${name} requires a value`);
      if (name === "--transcript") transcript = value;
      else if (name === "--artifacts") artifacts = value;
      else {
        if (!/^\d+$/.test(value) || Number(value) <= 0) throw new CliUsageError("--timeout-ms must be a positive integer");
        timeoutMs = Number(value);
      }
      continue;
    }
    if (!arg.startsWith("-")) {
      if (command !== undefined) {
        throw new CliUsageError(`unexpected argument ${arg} for run`);
      }
      if (workspace !== undefined) {
        throw new CliUsageError(`unexpected argument ${arg}; only one workspace is allowed`);
      }
      workspace = arg;
      continue;
    }
    throw new CliUsageError(`unknown option ${arg}`);
  }
  if (noMirror && (mirrorTo !== undefined || mirrorTokenFile !== undefined || mirrorHost !== undefined || mirrorRedact)) {
    throw new CliUsageError("--no-mirror excludes --mirror-to, --mirror-token-file, --mirror-host and --mirror-redact");
  }
  if (command === "run") {
    if (input === undefined) throw new CliUsageError("run requires --input <path> (or --input -)");
    if (format !== "jsonl") throw new CliUsageError("run requires --format jsonl");
    return {
      help: false,
      command,
      ...(profile === undefined ? {} : { profile }),
      input,
      format,
      ...(transcript === undefined ? {} : { transcript }),
      ...(artifacts === undefined ? {} : { artifacts }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(record === undefined ? {} : { record }),
      ...mirrorFields({ mirrorTo, mirrorTokenFile, mirrorHost, mirrorRedact, noMirror }),
    };
  }
  return {
    help: false,
    ...(lspDoctor ? { lspDoctor: true } : {}),
    ...(profile === undefined ? {} : { profile }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(record === undefined ? {} : { record }),
    ...mirrorFields({ mirrorTo, mirrorTokenFile, mirrorHost, mirrorRedact, noMirror }),
  };
}

/** Only the mirror options that were actually given: an absent one leaves the environment alone. */
function mirrorFields(values: {
  mirrorTo?: string;
  mirrorTokenFile?: string;
  mirrorHost?: string;
  mirrorRedact: boolean;
  noMirror: boolean;
}): Pick<CliOptions, "mirrorTo" | "mirrorTokenFile" | "mirrorHost" | "mirrorRedact" | "noMirror"> {
  return {
    ...(values.noMirror ? { noMirror: true } : {}),
    ...(values.mirrorTo === undefined ? {} : { mirrorTo: values.mirrorTo }),
    ...(values.mirrorTokenFile === undefined ? {} : { mirrorTokenFile: values.mirrorTokenFile }),
    ...(values.mirrorHost === undefined ? {} : { mirrorHost: values.mirrorHost }),
    ...(values.mirrorRedact ? { mirrorRedact: true } : {}),
  };
}

/** The environment the config loader sees, with the flag already applied. */
/**
 * The environment the config loader sees, with the flag already applied.
 * The workspace positional wins over LOCALHARNESS_WORKSPACE.
 */
export function cliEnv(
  options: CliOptions,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...env,
    ...(options.profile === undefined ? {} : { LOCALHARNESS_PROFILE: options.profile }),
    ...(options.workspace === undefined ? {} : { LOCALHARNESS_WORKSPACE: options.workspace }),
    ...(options.record === undefined ? {} : { LOCALHARNESS_RECORDING: options.record ? "on" : "off" }),
    ...(options.mirrorTo === undefined ? {} : { LOCALHARNESS_MIRROR_URL: options.mirrorTo }),
    ...(options.mirrorTokenFile === undefined
      ? {}
      : { LOCALHARNESS_MIRROR_TOKEN_FILE: options.mirrorTokenFile }),
    ...(options.mirrorHost === undefined ? {} : { LOCALHARNESS_MIRROR_HOST: options.mirrorHost }),
    ...(options.mirrorRedact === true ? { LOCALHARNESS_MIRROR_REDACT: "on" } : {}),
  };
}
