# LocalHarness CLI

Terminal host for the same core described in
[ARCHITECTURE.md](../../ARCHITECTURE.md). The CLI is a thin adapter:
orchestrator and transcript come from `@localharness/core`, tool and prompt
composition from `@localharness/host`, configuration, policy and the event sink
from `@localharness/tools-node`, the client from `@localharness/provider-llamacpp`.
These are the same libraries the extension uses, and it is why
`npm run test:parity` can compare the run contracts the surfaces actually emit.

## Getting started

No binary release has been published yet, so for now the CLI is built from a
clone with npm and Node.js 24.13.0 or 24.19.0 (the versions whose licence ships
in `legal/`; see the [quick start](../../README.md#quick-start)):

```text
git clone https://github.com/carumine/localharness && cd localharness
npm ci
npm run install:all -- --only cli
```

Once a release exists you will not need npm or Node to use LocalHarness. The
release installers download the correct x64 package and verify its checksum
before copying it (until then they stop with "No LocalHarness release has been
published yet" and print the commands above):

```powershell
# Windows PowerShell: add -All for CLI + VS Code
$installer = Join-Path $env:TEMP "install-localharness.ps1"
Invoke-WebRequest https://github.com/carumine/localharness/releases/latest/download/install-localharness.ps1 -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -All
```

```bash
# Linux: --all installs CLI + VS Code
curl -fL https://github.com/carumine/localharness/releases/latest/download/install-localharness.sh -o /tmp/install-localharness.sh
sh /tmp/install-localharness.sh --all
```

The command builds the standalone for the current system, copies it into a
stable per-user directory and makes it available in new terminals:

| System | Installed package | Command on `PATH` |
|---|---|---|
| Windows | `%LOCALAPPDATA%\Programs\LocalHarness` | `localharness.exe` in the same directory |
| Linux | `~/.local/share/localharness` | `~/.local/bin/localharness` launcher |

No administrative privileges are required. On Linux it updates the startup file
of the current shell when `~/.local/bin` is not already on `PATH`; on Windows it
updates the user `PATH` without using `setx`, which can truncate long values.
After installing, open a new terminal.

From any folder:

```powershell
cd <workspace>
localharness --profile <name>
```

If `defaultProfile` names the profile you want, the command is simply
`localharness`. The current directory becomes the workspace. The standalone runs
without Node and without `node_modules`; to upgrade, re-run the release
installer, or `npm run install:all` in an updated clone.

If you develop from source you can still build and install your own copy:

```text
npm ci
npm run install:all
npm run install:all -- --only cli
npm run install:all -- --dry-run
npm run install:cli
npm run install:cli -- --install-dir <directory>
npm run install:cli -- --no-path
# Linux only:
npm run install:cli -- --bin-dir <directory>
```

`--no-path` installs the files but leaves registering the command to the user.
Alternatively, an uninstalled build still starts directly from
`dist-standalone\localharness.exe` on Windows or `./dist-standalone/localharness` on
Linux.

The workspace is the current directory, or `LOCALHARNESS_WORKSPACE` when set:
`app.ts` resolves `env.LOCALHARNESS_WORKSPACE ?? process.cwd()`. Configuration is
global — `~/.localharness/config.yaml`, or `LOCALHARNESS_CONFIG` — and applies to
every workspace: an unknown key is fatal at startup, and API keys do not live in
the file but in the variable named by `model.apiKeyEnv`.

## Surfaces

`main.ts` is only the executable entry point; lifecycle and dispatch live in
`app.ts`, while persistent chats and permission overrides are isolated in
`chatController.ts` and `sessionPermissions.ts`. `--help`, `run`, `transcript`
and the interactive session return their own exit code instead of calling
`process.exit()`, so the transcript has time to close.

| Command | What it does |
|---|---|
| _(none)_ | interactive session |
| `run` | one headless run, JSONL only |
| `transcript validate` / `replay` / `export` | read-only audit of a run file; `export` decrypts one file |
| `transcript reasoning` | the model's reasoning next to its answer and tool calls, per generation |
| `storage …` | this device's storage key and its encrypted files |
| `memory import` / `list` | the memory store from the terminal |

`localharness --help` prints the options by section; `localharness <command>
--help` (`run`, `transcript`, `storage`, `memory`) prints that command's help.
The texts live in `options.ts` (`CLI_USAGE`, `RUN_USAGE`, …), and
`tests/help.test.ts` reads the flags, subcommands and `LOCALHARNESS_`
variables from the sources, so one added without help fails the tests.

The parser (`options.ts`) is hand-written and deliberately narrow: it accepts
flags only, and an unknown flag, one positional too many or a `--profile`
without a value stops startup instead of degrading to the default profile — a
session that silently ran under the wrong profile is a session that ran under a
policy the user did not choose. Profile precedence is decided in one place:
`--profile` > `LOCALHARNESS_PROFILE` > `defaultProfile`.

## Interactive session

Session commands (`commands.ts`, `SESSION_HELP`). `/help <command>` prints the
full help of one command, from `CHAT_COMMAND_REFERENCE` in
`@localharness/host`, the reference the other surfaces share:

| Command | Alias | Effect |
|---|---|---|
| `/profile` | `/profiles` | lists profiles, with the active one marked `*` |
| `/profile <name>` | | switches profile; exact match only |
| `/resume` | `/chats` | lists the saved chats of this workspace |
| `/resume <id>` | | reopens a chat; the conversation continues |
| `/history [text]` | | lists or filters chats by id and title |
| `/new` | | starts a new chat without restarting the CLI |
| `/compact [focus]` | | summarises the conversation and continues from the summary |
| `/memory [text]` | | shows the memory index, or searches it |
| `/record [on\|off\|save\|discard]` | | shows or changes whether this chat is written to disk |
| `/status` | | reprints workspace, profile, services and archive |
| `/diff` | | shows the current Git diff with coloured lines |
| `/undo` | | reverts the last verified LocalHarness mutation |
| `/permissions` | | shows the effective session permissions |
| `/permissions <profile\|ask\|allow\|deny>` | `/permission` | applies an override to the current chat only |
| `/ssh allow\|deny\|profile` | | admits or blocks SSH for the current chat only |
| `/verbose` | | toggles full tool output, detailed LSP results and metrics |
| `/diagnostics` | `/diagnostic` | redacted support report, then offers to save it |
| `/help` | `/?` | this list |
| `/help <command>` | | the full help of one command |
| `/exit` | `/quit` | closes the session |

Any other line is a message, and `@path` attaches the contents of a file. An
unknown command (`/profle`) is **reported back**, not sent to the model: a typo
that becomes a prompt is how a user ends up believing they switched profile
when they did not.

The default view is compact: the banner shows workspace, profile, model,
permissions and archive. A successful tool call keeps only its title; a failure,
denial or cancellation keeps its short reason. The content that was read is not
dumped into the terminal, and costs appear once, in the footer. `/verbose`
restores the previous tool outcome details, including verification results,
complete errors and output, plus clean and skipped LSP results and the metrics
of every generation; new LSP errors are visible in compact mode too.
`LOCALHARNESS_VERBOSE=1` enables verbose output from startup. Colours and the
spinner are active only on an interactive terminal. `NO_COLOR=1` disables
colours; pipes, redirects and `run` mode stay machine output with no animation.

`/undo` is deliberately fail-closed: it acts only on the last commit the host
created on the dedicated `localharness/auto` branch, and only if every file still
matches the verified state. If the user has modified them meanwhile, it reports
a conflict instead of overwriting them, and it is refused when file writes are
denied (by the profile or by `/permissions deny`). The `/permissions` and
`/ssh` overrides do not change the profile on disk: a `deny` written in the
profile holds under every mode, and `/new`, `/resume <id>` and
`/profile <name>` go back to the profile.

Switching profile changes the endpoint and continues the same conversation: the
history persisted in the transcript is replayed to the new model. Reasoning that
was not persisted is not invented during replay.

`/diagnostics` prints the report **before** a file exists, and writes nothing
without an explicit `y`: what leaves the machine in a report is what the user
has already read.

The session transcript goes to
`~/.localharness/transcripts/<timestamp>-<workspaceName>.jsonl`. On shutdown,
processes, MCP and LSP are closed with `Promise.allSettled` and then the flush
happens: if the flush fails it says so (`WARNING: transcript not fully saved`)
rather than hiding it.

Assistant output is visibly prefixed `LocalHarness AI`. Transcripts can contain
prompts, code, tool output, paths and images. See the repository README,
section "Data and privacy", before configuring an external provider.

## `run` — headless

```powershell
localharness run --profile <name> --input prompt.txt --format jsonl `
  --transcript run.jsonl --artifacts artifacts/ --timeout-ms 600000
```

- `--input <path>`, or `--input -` to read the prompt from stdin. `@path`
  mentions expand exactly as in a session: text files become fenced blocks,
  and images become `image_url` parts when the probe and profile allow vision.
  Attached and skipped mentions are reported on stderr and in the user
  message's optional `mentions` field, with paths, sizes and skip reasons;
  image data URLs are never written to the run transcript. A mention that is
  not a readable workspace file stays as prose. `run` has no MCP runtime, so
  `@mcp:…` tokens also stay as prose;
- `--format jsonl` is mandatory and is the only accepted value;
- `--timeout-ms <n>` must be a positive integer;
- `--transcript <path>`: if the path is already taken the run stops, because a
  transcript holds exactly one run (`createRunEventSink` fails closed if the
  path is taken or cannot be opened). Without the flag, the contract ends up in
  `~/.localharness/runs/<runId>.jsonl`;
- `--artifacts <dir>` writes a manifest (`schemaVersion: 2`) with the build
  identity (version, `buildId`, `standalone`), the profile, the provider, the
  transcript path and its SHA-256 — computed **after** the flush, so it
  describes the file that exists and not the one being written — plus timings
  and peak memory;
- no approval can be resolved: requests **fail closed**;
- `start_process`, `read_process_output`, `await_process_output` and
  `stop_process` are available here as in the chat whenever the host supplies
  its process manager. Whatever the run started is stopped when it ends;
- stdout is machine output, diagnostics go to stderr.

Exit codes are derived from the `run_finished` event, not chosen by hand (the
default is 17, internal error):

| Code | Meaning |
|---|---|
| 0 | succeeded |
| 10 | denied by policy |
| 11 | cancelled |
| 12 | timeout |
| 13 | provider or context |
| 14 | a tool failed: non-zero command, red test |
| 15 | unverified mutation, failed rollback or unresolved warning |
| 17 | internal error |

14 and 15 must be told apart. **15** says a tool promised to change certain
paths and could not confirm it: suspect the workspace. **14** says a tool
failed, and the files touched along the way were noted, not promised.

## `transcript validate` / `transcript replay`

Audit replay and nothing more: it decodes a RunEventV1 JSONL, checks schema and
lifecycle, and re-emits. **It does not call the model, does not execute tools
and does not touch the workspace** — evidence you must execute in order to read
is not evidence.

Exit: `0` valid, `1` read but invalid, `2` unreadable, meaning nothing was
verified. A file without `run_finished` is reported as **crash evidence**, not
rejected, unless `--require-finished` says otherwise.
`replay --format canonical` re-emits the stable form; `--format jsonl|canonical`
applies only to `replay`, just as `--require-finished` applies only to `validate`.

## `transcript reasoning`

```bash
localharness transcript reasoning --input run.jsonl                  # readable
localharness transcript reasoning --input transcript.jsonl --format jsonl > steps.jsonl
```

For failure analysis: one block per generation with the model's reasoning, its
visible answer and each tool call with its arguments and result (`succeeded`,
`failed: CODE: message`, `denied`, `no result`), then how the turn or run
ended. It reads a chat transcript (the interactive hosts, the benchmark's
per-task `transcript.jsonl`) or a RunEventV1 file, plain or encrypted (the
storage key is asked as for `export`). `--format jsonl` writes a `transcript`
header line, one `generation` line per generation (`generation`, `reasoning`
with `text`, `originalBytes`, `truncated`, `redactions`, `text`, `actions`) and
an `end` line with the stop reason. A torn last line is skipped and counted.
Exit `0` read, `1` no events, `2` unreadable.

Reasoning is in the file only when the profile that produced it had:

```yaml
transcripts:
  reasoning: true              # default false
  reasoningMaxBytes: 262144    # per generation; head and tail kept beyond it
```

Without it the command lists the actions and says on stderr why the reasoning
is missing. Generations aborted mid-stream (cancel, loop guard, transport) leave
no reasoning record; a loop guard hit keeps its own `degeneration_detected`
tail.

## Tool process isolation

There is no operating-system boundary: every tool process runs
**host-filtered**, with the permissions of the LocalHarness process. What remains,
and what it actually guarantees, is:

- explicit policies for writes, terminal, network, MCP and background
  processes;
- confinement of every path relative to the real workspace;
- a bound on output size;
- a single launch point for every process (`spawnToolProcess`), which
  `npm run check-process-seam` makes statically mandatory: no other source
  module may import `node:child_process`.

The real level travels with every call in a `ProcessIsolationDescriptor` and
ends up in the run manifest: `level: "host-filtered"`, `backend: "none"`,
`sshPolicy: "blocked"`. It cannot take any other value, so a run cannot claim a
kernel boundary it does not have.

## Files the project can supply

- `LOCALHARNESS.md` in the workspace root: the project's conventions, appended to
  the system prompt with a provenance marker. Limit 16,384 characters, beyond
  which it is truncated and said to be. Missing, empty or binary counts as
  `undefined`: a session never fails because of this file. It is text written by
  the workspace, trusted exactly as much as an `@file` attachment, and it cannot
  override host verification or policy.
- `AGENTS.md` in the workspace root is read in its place when there is no
  `LOCALHARNESS.md` (or it is empty): the file several coding agents share. The
  two are never merged, and the marker names the file the text came from.
- `localharness.policy.yaml` in the root: Policy-as-Code that can only **tighten**
  the global policy — a workspace denial wins, an abstention leaves the decision
  to the configuration. Limits: 64 KB, 100 rules, 50 values per rule. Unreadable,
  too large, malformed or invalid **stops host startup**, so a typo cannot
  quietly weaken the restrictions that were asked for.

## Environment variables

`LOCALHARNESS_CONFIG`, `LOCALHARNESS_PROFILE`, `LOCALHARNESS_API_KEY`,
`LOCALHARNESS_API_BASE`, `LOCALHARNESS_WORKSPACE`, `LOCALHARNESS_VERBOSE`,
`LOCALHARNESS_RECORDING`, `NO_COLOR`; `localharness --help` says what each does.

## Tests

```powershell
npm test -w @localharness/cli
```

## Layout

| Folder | Holds |
|---|---|
| `src/` | the modes: `main.ts` (the `localharness` binary), `app.ts` (interactive chat), `headless.ts` (`run`), `transcript.ts` (`transcript validate`/`replay`), and `options.ts`, which parses all of them |
| `src/chat/` | the conversation: the chat controller, slash commands, queued input, session permissions, profile switching and the diagnostics projection |
| `src/terminal/` | what reaches the terminal: the renderer and its formatting rules |

`app.ts` and `headless.ts` stay at the top on purpose: they read the package
version relative to where they are built.
