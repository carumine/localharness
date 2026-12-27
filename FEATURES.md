# LocalHarness features

One page that lists what LocalHarness does, surface by surface and section by
section, with a pointer to the document that explains each item. It is an
inventory, not a tutorial: the [README](README.md) explains how to turn things
on, [SECURITY.md](SECURITY.md) says what each boundary does and does not
protect, and [ARCHITECTURE.md](ARCHITECTURE.md) says who owns what.

Everything below is off by default unless the table says otherwise, and every
switch can be written in `~/.localharness/config.yaml`: in a profile, or in one
of the three machine sections next to the profiles (`mirror`, `remote`,
`webHost`). Command-line options and VS Code settings stay as overrides, with
one precedence everywhere: option > VS Code setting > environment variable >
`config.yaml` > default (see [Configuration](#configuration)). Nothing here phones home: there are no accounts, no telemetry and no
crash reporting.

**Contents**

- [Surfaces](#surfaces)
- [Configuration](#configuration)
- [The contract: RunEventV1](#the-contract-runeventv1)
- [Tools the model can call](#tools-the-model-can-call)
- [Policies and permissions](#policies-and-permissions)
- [Session commands](#session-commands)
- [Recording, encryption, memory, history](#recording-encryption-memory-history)
- [Profiles for confidential code](#profiles-for-confidential-code)
- [Consultation and delegation](#consultation-and-delegation)
- [Artifacts](#artifacts)
- [Artifacts hub](#artifacts-hub)
- [Browser tests](#browser-tests)
- [Serving the web host to other devices](#serving-the-web-host-to-other-devices)
- [Remote host: one chat on several devices](#remote-host-one-chat-on-several-devices)
- [Mirror: watch a chat that runs elsewhere](#mirror-watch-a-chat-that-runs-elsewhere)
- [Phone notifications](#phone-notifications)
- [Voice and images](#voice-and-images)
- [Model and context management](#model-and-context-management)
- [Code intelligence](#code-intelligence)
- [Installation and packaging](#installation-and-packaging)
- [Verification gates](#verification-gates)
- [Non-goals](#non-goals)

## Surfaces

| Surface | Package | What it is |
|---|---|---|
| CLI | `apps/cli` | Interactive terminal session and the headless `localharness run`; `transcript`, `storage` and `memory` subcommands act on the same files from any terminal |
| Web UI | `apps/web` | `localharness-web`, a local HTTP host with SSE streaming and a phone-friendly page; also the hub that receives mirrored chats and published artifacts |
| Desktop | `apps/desktop` | A sandboxed Electron shell for Windows that embeds the web page |
| VS Code | `apps/vscode-extension` | A chat view in the editor with diff review, Accept/Undo, an artifacts panel and a remote mode that drives a web host |

All four run against a local `llama-server` or any OpenAI-compatible endpoint;
a profile with `model.provider: anthropic` runs against the Anthropic Messages
API (used for workers and consultants). Every surface labels assistant
replies as AI-generated. Where the hosts differ on purpose, the matrix in
`packages/host/src/surface.ts` says so, and a test re-reads the source lines
that prove each claim (`npm run check-surface`).

## Configuration

- **One file for every surface**: the CLI, VS Code and `localharness-web` read
  `~/.localharness/config.yaml` (or `LOCALHARNESS_CONFIG`); every profile is
  validated at startup, unknown keys are refused, secrets are referenced by
  file path or variable name and never written in it.
- **Machine sections** at the root, the same for every profile: `mirror:`
  (`url`, `tokenFile`, `host`, `redact` — CLI and VS Code), `remote:` (`url` —
  VS Code only) and `webHost:` (one key per `localharness-web` flag:
  listener, token, notifications, mirror hub, artifact hub). VS Code reads
  them before any profile, so a profile mistake does not block remote mode.
- **Overrides**: flags and `localharness.*` settings win over the file; `/status`
  names where the running mirror came from, and the web host's startup lines
  name the `webHost` keys it used. `localharness --no-mirror` starts a session
  without the file's mirror.

## The contract: RunEventV1

- **Append-only JSONL stream** emitted by every run; the public record of what
  happened. See [What sets it apart](README.md#what-sets-it-apart).
- **Fail-closed validator**: a run that ended with a tool still running, an
  approval never resolved, a mutation never verified nor rolled back, or a
  `succeeded` outcome next to a failing exit code is rejected.
- **Parity across surfaces**: each host writes its own file and
  `npm run test:parity` compares what they actually emitted.
- **Host-owned exit codes** for `localharness run` (`0` succeeded, `10` denied,
  `11` cancelled, `12` timed out, `13` provider, `14` tool or turn, `15`
  unverified mutation, `17` internal); the table is generated from the code
  ([ERROR-CODES.md](packages/protocol/ERROR-CODES.md), [TURN-STATE.md](packages/core/TURN-STATE.md)).
- **Transcript tools**: `transcript validate`, `transcript replay` (never calls
  a model or a tool), `transcript export` (decrypt one file, as an explicit
  act), `transcript reasoning` (the model's reasoning next to its answer, when
  `transcripts.reasoning` is on; the web page shows it as a closed Reasoning
  block in a reopened chat and in a mirrored copy).
- **Run manifest** (`--artifacts <dir>`): version, build, profile, redacted
  endpoint, timings and memory peak per run.

## Tools the model can call

The catalogue is composed by the host (`composeHostTools`); a profile's
policies decide which are registered and which ask first.

| Group | Tools | Notes |
|---|---|---|
| Files | `read_file`, `write_file`, `edit_file`, `delete_file`, `find_files`, `search_text` | Paths confined to the real workspace; output bounded; `read_file` answers with changed lines after a context handoff; multi-file edits are transactional and recoverable after a kill |
| Terminal | `run_command` | One launch point for every process (`check-process-seam`); per-command timeouts from the profile; a timeout or Stop kills the whole process group (POSIX) or tree (Windows); output kept head and tail; ANSI colour stripped; sensitive-file readers caught by name |
| Background processes | `start_process`, `read_process_output`, `await_process_output`, `stop_process` | Registered only with `tools.backgroundProcesses: true` |
| Web | `web_search`, `web_fetch` | Always registered; `tools.webPolicy` decides; DuckDuckGo then Brave Search, the result names the engine; `web_fetch` returns Markdown in parts |
| Memory | `memory_save`, `memory_search`, `memory_forget`, `codebase_search` | With `memory:`; `codebase_search` with `memory.codeIndex: true` |
| Other hosts | `consult_expert`, `delegate_task` | See [Consultation and delegation](#consultation-and-delegation) |
| Artifacts | `artifact_publish` | With `artifacts:`; see [Artifacts](#artifacts) |
| Browser | `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_select`, `browser_upload`, `browser_wait`, `browser_logs`, `browser_screenshot`, `browser_report`, `browser_close` | With `browser:`; `tools.browserPolicy` decides; see [Browser tests](#browser-tests) |
| MCP | servers from `mcp.servers.<name>` | stdio servers, `tools.mcpPolicy` |

Guards around tool use: a repetition loop, identical calls (`agent.maxIdenticalCalls`),
repeated failures, degenerate output and dropped provider streams stop or retry
a turn without ending the chat; one oversized tool result is cut to a share of
the window (`agent.toolResultContextShare`) instead of costing the conversation;
a refusal is answered as a refusal, not as a malformed call.

## Policies and permissions

- **Per-profile policies** (`tools:`): `fileWritesPolicy`, `terminalPolicy`,
  `mcpPolicy`, `mcpReadOnlyPolicy`, `delegationPolicy`, `webPolicy`, `browserPolicy`,
  `sensitiveFiles`, `sshPolicy`, `destructiveCommands`, `destructiveCommandPatterns`,
  `backgroundProcesses`, `shell`, `commandTimeouts`.
- **Destructive command lines are confirmed under an allowed terminal**
  (`tools.destructiveCommands`, default `ask`): recursive removal of a
  directory no build recreates (single files, `node_modules`/`dist`/`build`-like
  directories and temporary scratch space go without a question), `xargs rm`,
  removal outside the workspace, `git reset --hard`, `git clean -f`,
  `find -delete`, `dd of=`, `truncate`, `mkfs` and the disk tools, plus
  `destructiveCommandPatterns`. Not a session mode: "Approve for me" asks too.
- **Session modes**: `/permissions profile|ask|allow|deny` and `/ssh profile|allow|deny` for
  one chat on one profile; a `deny` written in the profile holds under every
  mode; `webPolicy`, `sensitiveFiles` and `destructiveCommands` never change at
  runtime. VS Code's Allow also admits MCP tools their server declares
  read-only (`mcpReadOnlyPolicy`).
- **Workspace policy** (`localharness.policy.yaml`): can only make a profile
  stricter — path and content rules for writes, `unstructuredTools: deny`,
  recording caps. The policy file itself is always protected.
- **Project instructions**: `LOCALHARNESS.md` (or `AGENTS.md`) is added to the
  system prompt, marked as conventions and never as policy.
- **Isolation stated honestly**: tool processes run `host-filtered`, with the
  permissions of the LocalHarness process. The run manifest cannot claim a
  protection the host does not have.
- **Review before keeping (VS Code)**: every mutation is shown with a diff and
  Accept/Undo; the CLI and the web host commit each verified mutation on a
  dedicated `localharness/auto` ref so `/undo` can revert it without touching
  the user's branch, index or HEAD.
- **Consent prompts**: `ask` means a person answers; `localharness run` fails
  closed on anything that would ask.

## Session commands

`/help`, `/status`, `/memory`, `/new`, `/profile`, `/compact`, `/record`,
`/mirror`, `/diff`, `/resume`, `/history`, `/undo`, `/permissions`, `/ssh`,
`/verbose`, `/diagnostics`, `/exit`, with a per-surface table in
[Session commands](README.md#session-commands). A `/` in an empty VS Code box
opens a menu; an unknown `/word` is refused and never sent to the model;
`//text` escapes. Answers are shown to the person only, outside the transcript.

## Recording, encryption, memory, history

- **Recording** (`storage.recording: on|off|ask`, `--record`/`--no-record`,
  `/record on|off|save|discard`): whether a chat is written at all; the file
  is always a prefix of the chat. The CLI prompt and the VS Code status bar
  show the state. A chat view that is opened and closed without a message
  leaves no file.
- **Encryption at rest** (`storage.encryption: required`): AES-256-GCM JSONL
  segments with HKDF-derived keys for chats and run files; whole-file
  encryption for the SQLite memory and code index; a device keyring wrapped by
  a passphrase (scrypt) with a recovery key shown once; `storage init|status|
  passwd|rotate|export-key|import-key|migrate`. No plain fallback while the
  key is locked.
- **Memory** (`memory:`): a SQLite store per machine, FTS5 or embeddings,
  index of names and descriptions in the prompt, `memory import` from Markdown
  files with a front matter (the format Claude Code uses), kinds `user`,
  `feedback`, `project`, `reference`, `session`.
- **Code index** (`memory.codeIndex: true`): `codebase_search` and
  `localharness memory index`.
- **Shared work history** (`history:`): short entries written at the end of a
  CLI chat or at a compaction, kept in the transcript and optionally sent to a
  history service over HTTP with a device token; recent entries can be injected
  into the prompt by category.
- **Support report** (`/diagnostics`, *Show Support Report*): redacted before
  any copy or save, the same across surfaces.

## Profiles for confidential code

- `tools.sensitiveFiles` guards credential and key files by name across file
  tools, terminal readers and `search_text`; workers and consultants refuse
  them whatever the setting.
- `model.requireListedModel` stops every host unless the endpoint lists the
  configured model; `model.unreachableHint` says where to start the server.
- `privacy:` declares a **data class** (`public`, `internal`, `client`),
  blocked and allowed terms, and what happens on a finding (`block` or
  `mask`); `clientRoots` names the folders that hold client code.
- A workspace policy can forbid recording in a client repository.
- The scanner of the host runs on every request that leaves for a consultant
  (see below).

## Consultation and delegation

- **`consult_expert`**: the local model asks a stronger one. The consultant can
  be a command (`consult.command`), another profile (`consult.profile`) or the
  Claude Code extension in the editor (`consult.editor: claude-code`, with a
  pre-filled prompt and a preview in VS Code, also when connected to a web host).
- **Private consultation** (`consult.mode: abstract`): a fixed-form request
  (`problem`, `constraints`, `alternatives`), a scanner for secrets and blocked
  terms by motive, a preview of the exact bytes before they leave, one request
  to the Messages API, and an append-only audit file (`~/.localharness/audit/consult.jsonl`,
  mode 0600). Dossier consultants require `privacy.dataClass: public`.
- **`delegate_task`**: workers on other profiles (`delegate:`), with call,
  generation and time ceilings, writes off unless `allowWrites`, and never SSH.

## Artifacts

- `artifact_publish` publishes an **HTML page**, a **Markdown document** or an
  **SVG diagram** written in the workspace; publishing the same file again
  creates the next version, and every version stays on disk under
  `~/.localharness/artifacts/<date>/<slug>-<id>.<ext>` with an `index.json`.
- A **read-only server** in the host process (`serverHost`, `serverPort`,
  default loopback:8087): GET and HEAD only, published extensions only, paths
  confined to the folder (symlinks included), answers only to its own `Host`,
  HTML behind a CSP with `sandbox allow-scripts` and nothing remote, SVG
  without scripts, Markdown as escaped text.
- A block in the system prompt tells the model when an artifact is worth it and
  what never to put in one (remote resources, personal data, secrets).
- **Seeing them**: an Artifacts section in VS Code (sandboxed preview, open in
  browser, save a copy; in remote mode the list and the preview come from the
  host), the web sidebar, one line per publish in the CLI.

## Artifacts hub

For a fleet of machines: one `localharness-web` keeps the pages and hands out
one address for all of them, while every other machine publishes exactly as
before.

- **Publisher side**: `artifacts.hub: {url, tokenFile, publicBaseUrl}` in the
  profile. The local copy is written either way; the hub's address appears in
  the chat only if the hub took the bytes. A hub that is down, full or refusing
  costs the chat nothing and says so in one line; retries run on unref'd timers
  so a finished CLI still exits.
- **Hub side**: `--published-token-file` (a push token, 0600, at least 24
  characters; requires `--auth-token-file` and `--published-base-url`),
  `--published-dir`, `--published-retention-days` (90), `--published-max-mb`
  (1024).
- **Routes**: `POST /api/published` with the push token, dispatched before the
  chat's authentication gate and reading no body on `401`; `GET /a/…` for a
  page, the listing, `index.json` and the stable `/a/latest/<name>` bookmark,
  all behind the chat's own credential (`?token=` becomes an HttpOnly cookie
  with a 303).
- **Integrity**: declared size and sha256 are checked against the bytes, the id
  in the path must be the declared id, a repeated push is idempotent and the
  same id with other bytes is `409`; writes are confined and go through a temp
  file and a rename; retention runs on the hub's clock; the public address is
  named by the operator, never derived from `Host`.

## Browser tests

The model drives the Chrome or Edge already on the machine to test a web
application the way a person would, and the host writes the report.

- **Driver**: CDP over `--remote-debugging-pipe`, written by hand, no new
  dependency and no debugging port; launched through the one process seam with
  a temporary profile removed on close. Edge is found on Windows by default; a
  Linux machine needs Chrome or Chromium, or `browser.executable`.
- **What the model sees**: the accessibility tree reduced by the host to
  interactive elements, named containers and messages (6,000 characters by
  default; an open modal shows alone; tables show 5 rows, lists 30) with stable
  refs `eN`; after an action only what changed, the requests it caused and the
  console errors, after the host waited for the network to settle.
- **Policy**: `tools.browserPolicy` (default `ask`) confirms `browser_open` and
  `browser_upload` only; `allow` is what `localharness run` needs; `deny`
  removes the tools. It follows `/permissions`; a profile `deny` stays.
- **Origins**: `browser.allowedOrigins` (default loopback, any port), enforced
  at launch by the host resolver rules and per request by the Fetch domain;
  everything else is blocked and listed in the report.
- **Credentials**: `browser_type secret=NAME`; values from `browser.secretsFile`
  (0600) or `E2E_*` variables, never in arguments, results, transcript or
  report; a password field refuses literal text.
- **Uploads**: workspace files only (symlinks checked), at most 10 and 50 MB.
- **Report**: `browser_report` writes `report.md` and a self-contained
  `report.html` under `artifacts/browser/<date>-<slug>/`; the outcome is
  computed from the steps and checks, the model's verdict is shown apart.
- **Lifecycle**: one browser and one tab per chat; Stop cancels the action and
  leaves the browser open; closed by `browser_close`, a new chat, the end of the
  session or `browser.idleCloseMs` (10 minutes) without a call.
- **Gate**: `npm run smoke:browser` against two loopback pages; exit 2 (not
  verified) when no browser is installed.
- **Angular + PrimeNG**: `npm run smoke:primeng` drives a real PrimeNG order
  page (select and multi-select overlays, date picker, autocomplete, table with
  sort, filter and paginator, dialog, toast, upload) only through snapshot refs
  and checks what the server received; the app is outside the repository
  (`LOCALHARNESS_PRIMENG_URL`), exit 2 without it.

## Serving the web host to other devices

- `--host`, `--port`, `--allowed-host` (exact names, no wildcards; anything else
  is `421`), `--auth-token-file` (Bearer or a cookie from `/?token=`,
  constant-time comparison), `--no-auth` only as an explicit choice.
- A non-loopback listener **must** name its hosts and either carry a token or
  say `--no-auth`.
- `--resume <chat-id>` and `--resume-last` for running as a service
  (`deploy/systemd/localharness-web.service` is a template with placeholders).
- Every option but `--profile`, `--resume` and `--no-auth` also as a key of
  `webHost:` in `config.yaml`; a flag wins over its key.
- Same-origin and content-type checks on every mutating route; the cookie is
  `Secure` behind an HTTPS proxy.

## Remote host: one chat on several devices

- The VS Code extension can drive a `localharness-web` host instead of a local
  session (`remote.url` in `config.yaml`, or the `localharness.remote.url`
  setting over it; token in the OS keychain through *Set Remote Host Token*). The chat, profile, tools, files and terminal are
  the host's; every connected device sees the same conversation, one turn at a
  time, under one permission mode.
- The host's changes arrive as cards with **View diff** and **Undo**; artifacts
  are listed from the host's chat and previewed from its server.
- Settings are read from user scope only, so a checked-out workspace cannot
  redirect the chat.

## Mirror: watch a chat that runs elsewhere

A chat has an owner, the machine that runs it, and may have a hub that shows a
read-only copy. Approvals, `/stop` and every tool stay on the owner.

- **Owner switches**: the `mirror:` section of `config.yaml` (`url`,
  `tokenFile`, `host`, `redact`), read by the CLI and VS Code; over it the
  `LOCALHARNESS_MIRROR_*` variables, then CLI `--mirror-to`,
  `--mirror-token-file`, `--mirror-host`, `--mirror-redact`, `--no-mirror`, or
  VS Code `localharness.mirror.*` (the path of the token, never the secret); mid-chat
  with `/mirror on|off` in the CLI or **+ → Mirror this chat…** in VS Code, with
  a confirmation that says what leaves (everything from the first event) and a
  per-chat choice between masked and as-recorded. `localharness run` refuses
  the mirror flags.
- **Hub switches**: `--mirror-token-file` (a different secret from the page
  token), `--mirror-retention-days` (7), `--mirror-max-mb` (2048, 64 MiB per
  chat), or `webHost.mirror.{tokenFile,retentionDays,maxMb}` in `config.yaml`.
- **Contract**: `POST /api/mirror/<id>/events` idempotent by sequence with
  `409 {expected}` to resume; `DELETE` by the owner; `GET /api/mirror` and
  `GET /api/mirror/<id>/events` for the page. Copies are encrypted at rest
  like the hub's own transcripts, under a storage purpose of their own.
- **Redaction** masks credential-shaped text in the copy only; code, paths and
  host names are deliberately kept.
- **Mailbox**: a viewer may leave text (`POST /api/mirror/<id>/input`, same
  origin, 16 × 4000 characters); the owner reads it with a held
  `GET …/input?wait=` and it arrives as a notice in the CLI (`/mirror inbox`)
  or a draft in the VS Code composer. It becomes a message only if a person on
  the owner sends it; `/mirror input on|off` opens and closes the offer.
- **Page**: an «other devices» section lists copies with their host and whether
  the owner is live, and shows a copy that nothing on the page can steer.

## Phone notifications

Web Push from `localharness-web` when a turn finishes, stops or asks: encrypted
end to end to the browser's push service, VAPID keys generated locally, the
notice names an event and a profile and never chat content; `--notify-webhook`
sends the same minimal text ntfy-style. Add the page to an iPhone Home Screen
over HTTPS.

## Voice and images

- **Microphone** (`transcription:`): records in the page, converts to 16 kHz
  WAV, uploads through the host to a whisper.cpp server, and puts the text in
  the composer for review. No section, no microphone.
- **Spoken answers** (`speech:`): a local text-to-speech server (Piper) or the
  device's own voices; Markdown is turned into speakable prose first.
- **Images** (`images:`): an image mode in the composer that makes and edits
  pictures through a service the profile names; results are stored and named
  in the transcript, each labelled AI-generated in the page and in the PNG's
  metadata (IPTC `DigitalSourceType`). Photos can be attached by drag and drop or from a phone
  camera and are sent at the pixels the vision model uses.
- **Vision probe**: the web host re-probes its endpoint while a page is
  watching, so a model swap is noticed.

## Model and context management

- **Profile switching** keeps the conversation: nothing is rewritten or
  re-summarised, the transcript is replayed to the new endpoint.
- **`/compact [focus]`** summarises and continues; **context handoff**
  (`agent.contextHandoff`) opens a fresh context with a note near the window
  limit.
- **Model options**: `contextSize`, `maxOutputTokens`, sampling, reasoning
  effort, `chatTemplateKwargs`, `supportsImages`, `requireListedModel`.
- **Robustness**: a request the provider refuses for its size, a network blip,
  an answer cut at the output limit or a stalled stream are handled without
  ending the chat; a host reminder never breaks the provider's cached prefix.

## Code intelligence

Code intelligence is automatic diagnostics, not a set of model tools. After a
verified file edit, the host reads errors from the changed file and can ask for
a bounded correction; the language-server operations are not added to the
catalogue.

- **LSP bridge**: VS Code uses the editor's providers; the CLI and the web host
  connect stdio language servers declared in `lsp.servers` for the same
  automatic diagnostics. `localharness --lsp-doctor` still checks each server.
- **Server configuration**: each entry under `lsp.servers.<name>` keeps its
  `command`, optional `args`, `env`, `shell`, `timeoutMs` and `extensions`.
  For example:

  ```yaml
  lsp:
    servers:
      typescript:
        command: typescript-language-server
        args: ["--stdio"]
        extensions: [".ts", ".tsx", ".js", ".jsx"]
  ```

  Configuring a server does not add catalog tools. A missing server is reported
  without preventing the rest of the session from starting.
- **Self-correction** (`agent.selfCorrection`): an LSP check after each change,
  with bounded attempts.
- **Blocking warnings**: a relative import that resolves to nothing must be
  acknowledged before the turn ends.
- **Syntax trees**: tree-sitter grammars (vendored WASM with sources and hashes)
  behind file editing and syntax rechecks.

## Installation and packaging

- From source: `npm ci`, then `npm run install:all` (it builds by itself;
  CLI, VS Code extension, desktop on Windows; `--only` picks surfaces), with a
  verified manifest. Installing needs Node.js 24.13.0 or 24.19.0, the versions
  whose licence ships in `legal/`.
- Standalone CLI executable (`npm run build:standalone`), a VSIX for VS Code,
  an Electron package for Windows; release installers for Windows and Linux
  when a release exists.
- Third-party notices are shipped with every surface
  ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Verification gates

`npm test` (unit, integration, host contracts), `test:contract` (the same
scenarios on CLI, Web and VS Code), `test:parity` (RunEventV1 files compared),
`test:kat` (known-answer tests), `smoke:durability` (signals and a hard kill
against real processes), `smoke:cli` (the standalone binary outside the
repository), `test:e2e-vscode` (the VSIX in a real Extension Host),
`check-process-seam`, `check-api` (public exports, dependencies and bundle
size against a baseline), `check-surface`, `check-docs`, `check-audit`
(advisories in what ships), `lint`. No gate can pass without having run.

## Non-goals

- No operating-system sandbox: `ask` means user consent, not isolation.
- No hosted service, accounts or telemetry.
- Approvals from a mirror viewer, mirrors across accounts and transcript sync
  between machines are out of scope: there is no owner to resolve a conflict.
