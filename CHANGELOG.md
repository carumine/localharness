# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Handoffs keep the facts of the work.** After a context handoff the model sees
  every request it has not read yet in full, and for each passed command which
  files changed after it and which did not.
- **An answer that only repeats the model's reasoning is not a delivery.** When a
  long final answer is mostly a copy of earlier reasoning, the host keeps it out
  of the history, asks once more, and otherwise ends the turn as interrupted.
- **Full-screen chat in VS Code.** `LocalHarness: Toggle Full-Screen Chat` opens the
  conversation without the side areas, for narrow and phone-sized windows.
- **Action cards show only their title.** Output and details open on click, in the
  web page and in VS Code.
- **Messages typed during a model turn.** The CLI and VS Code queue human input
  while the model is working and deliver it at the next safe step. A command in
  that queue remains a barrier for the following lines, and `//text` still
  escapes a command as an ordinary message. The web host and remote VS Code chat
  queue them too, with the host's counter visible during the turn.
- **`view_image` for vision profiles.** A read-only workspace tool returns a
  textual path/size/hash observation plus an `image_url` part to the model.
  It is offered only when the profile or runtime probe supports images;
  tool-result text is capped without counting base64, and compaction drops
  the image with its message. PNG, JPG/JPEG, GIF and BMP up to 4 MiB are
  confined to the workspace; transcripts and replay keep no tool-image bytes.
- **Pictures made in image mode are marked as AI-generated** (in the spirit of
  the EU AI Act, Article 50(2)). The PNG carries an XMP packet with the IPTC
  `DigitalSourceType` (`trainedAlgorithmicMedia`, or
  `compositeWithTrainedAlgorithmicMedia` for an edit), a `Comment` text chunk
  and `Software: LocalHarness`, written right after IHDR; the service's other
  chunks are kept byte for byte. The conversation shows an *AI-generated* label
  beside the picture. A picture that cannot be marked is refused, not stored.
  README: *Responsible use and the EU AI Act*.
- **`config.yaml` is the one place a setting is written.** Two machine
  sections sit next to `profiles:`: `remote:` (`url`, `authTokenFile`; VS Code only) and
  `webHost:` (one key per `localharness-web` option: `host`, `port`,
  `allowedHosts`, `authTokenFile`, `workspace`, `resumeLast`, `notifications.*`,
  `published.*`). They are validated like a profile section (unknown keys
  refused, token paths absolute or under `~`). Flags and VS Code settings
  remain as overrides, with one precedence: option > VS Code setting >
  environment variable > `config.yaml` > default. The web host's startup lines
  name the `webHost` keys it used.
- **`remote.authTokenFile` for VS Code.** The remote chat reads the host's
  private token file again on every connection, with the same ownership,
  length and one-line checks as the web host. A manually stored key for the
  origin wins; a different `localharness.remote.url` disables the file. Failures
  name the path and rule in chat without exposing the token.
- **`localharness-web --workspace <dir>` / `webHost.workspace`.** The host can
  run its agent in a validated project folder while keeping private chats,
  project chats and `--resume-last` memory separate. The web page and remote
  VS Code chat show only the project basename beside the host name.
- **`FEATURES.md`**, one page that lists every feature by surface and section
  with a pointer to where it is explained, and a CI workflow (`.github/workflows/ci.yml`)
  that runs the gates of `CONTRIBUTING.md` on Node 22 and 24, next to the
  Dependabot configuration the changelog already described.

- **Artifact hub: published pages served from one machine (`artifacts.hub`,
  `--published-*`).** A profile with `artifacts.hub.url` and
  `artifacts.hub.tokenFile` sends a copy of every `artifact_publish` to a hub,
  and the address written into the transcript is the hub's, not this machine's:
  a diagram generated on a workstation opens on the phone over the tailnet
  while the publishing host stays where it is. The hub is an ordinary web host
  turned on with `--published-token-file` and `--published-base-url`; reading a
  page needs the chat's own credential, so `--auth-token-file` is required too,
  and `/a/…` never answers anonymously. `--published-dir` (default
  `~/.localharness/published`), `--published-retention-days` (90) and
  `--published-max-mb` (1024) tune the folder; the oldest copies go first when
  it fills. Two credentials for two jobs: the push token writes that one folder
  and nothing else — it cannot read the listing, open a page or touch the chat —
  and it lives in a `0600` file, never in a URL or a command line. Before
  anything is written the hub compares the declared size with the bytes, the
  bytes with the declared sha256, and the id inside the path with the id the
  push declares, then confines the write to its own folder; a repeated id is
  idempotent and keeps the entry the hub already has (its origin and the time
  it arrived, so a retry never restarts the retention clock), and the same id
  with different content is refused. Retention runs on the hub's clock, not
  the publisher's; the hub's folder is owner-only (`0700`). A hub started with
  the same value in `--published-token-file` and `--auth-token-file` refuses to
  start, because one secret for both jobs would hand every publisher the chat. A hub that is down, full or
  unauthenticated costs the publishing chat nothing: file, transcript and local
  preview are already written when the push starts, retries are bounded and run
  detached, a refused token stops pushing for that chat, and the tool hands out
  a hub address only when the hub accepted the copy. New protocol envelope
  (`ArtifactPush`, `parseArtifactPush`, `artifactUrlUnder`), new routes
  `POST /api/published` and `GET /a/…` on the web host, and `artifact_publish`
  unchanged for a profile with no `hub:`.

- **Data classes (`privacy:`).** A profile has a data class: `public`,
  `internal` (default) or `client`. In `client` the class requires
  `tools.webPolicy: ask|deny`; `privacy.clientRoots` holds every workspace
  inside the listed folders to those rules under any profile.

- **Reasoning record (`transcripts.reasoning`).** Off by default. When a
  profile turns it on, each completed generation's `reasoning_content` is
  written as an `assistant_reasoning` transcript event and projected into the
  run contract as a new RunEventV1 `reasoning` event (additive to v1; streams
  from profiles without it are unchanged), linked by generation to the answer
  and tool calls. The text is masked with the secret rules and cut to
  `transcripts.reasoningMaxBytes` (default 256 KiB, head and tail kept, cut
  declared); it follows recording and encryption like every event. It never
  reaches the model: replay, compaction and the shared history skip it, and
  the provider-bound requests are byte-identical with it on or off.
  `localharness transcript reasoning --input <file> [--format text|jsonl]`
  pairs reasoning and actions per generation from a chat transcript or a run
  file, plain or encrypted.
- **On-demand LSP servers.** The CLI and web workspace host no longer start
  every `lsp:` server at session startup or use the whole workspace as its
  root. The first matching file operation starts one supervised process per
  server and project root; successful `read_file` calls warm it in the
  background. Project markers select the root, with a `.git` fallback, and each
  server keeps at most two roots (LRU eviction) with a 10-minute idle timeout.
  Missing executables are still reported without breaking the session.
- **`localharness --lsp-doctor`.** Starts each language server of the
  profile's `lsp:` section once and prints whether its executable is found,
  whether it answers `initialize` within 15 s, its main capabilities, whether
  it answers `shutdown`, and the error; exit 0 when every server started, 1
  otherwise. Before, the flag was parsed and opened a normal session.
- **Help on every surface.** `localharness --help` is grouped by start and
  profile, model, permissions, memory and history, recording and encryption,
  diagnostics and environment, with defaults and examples;
  `localharness <run|transcript|storage|memory> --help` prints that
  command's options, exit codes and examples, and a wrong invocation is
  followed by the help of the command it was meant for.
  `localharness-web --help` gives every option with its default and a
  complete start behind `tailscale serve`. In every chat, `/help <command>`
  explains one command: its forms, what it changes in the session and the
  permissions, where it works and examples. Tests read the flags,
  subcommands, chat commands and environment variables from the sources, so
  one added without help fails.
- **Shared work history (`history:`).** When the CLI exits, or a chat is
  replaced with `/new` or `/resume <id>`, one short generation writes a few
  entries of the work (session, decisions, results, measurements, solutions,
  procedures); a compaction turns its summary into entries without another
  generation. They are a `history_entries` event of the transcript and follow
  its recording and encryption. `share: false` is the default; with
  `share: true` they also go to a history service with a device token, and
  wait in `history-queue.jsonl` (mode 0600, none under required encryption)
  when it does not answer. `inject: true` starts a session with the recent
  entries of its category or project, within `injectMaxChars`; without
  `share` it asks only for `history.category`, and nothing about the
  workspace leaves. Only the CLI writes entries so far.
- **Diff and Undo of the host's changes in VS Code remote mode.** The web host
  journals each verified `edit_file`, `write_file` and `delete_file` change in
  memory with its before and after (the editor's own
  review snapshots; no Git needed, nothing written to disk) and serves it on
  `GET /api/changes`, `GET /api/changes/file` and `POST /api/changes/undo`,
  with a `changes_updated` event. The extension shows a card per change on its
  tool call ("Applied on <host>"), the diff in VS Code's diff editor on
  read-only `localharness-remote:` documents, and Undo / Undo all of the newest
  changes after a confirmation. Undo is conditional (never overwrites a newer
  edit), newest first, refused during a turn and where file writes are denied,
  and recorded as a `workspace_undo` event.
- **`localharness-web` as a service.** `--resume <chat-id>` reopens one chat at
  startup and exits 1 if it is missing; `--resume-last` reopens the chat that
  was active last on a host started the same way (same `--profile`), following
  the chat changes clients make. The empty chat each start begins with is
  deleted once the chosen one is open. Example systemd user unit in
  `deploy/systemd/`, guide in README → Run as a service.
- **Phone notifications from `localharness-web`.** When a turn finishes, stops
  or fails, or an approval is waiting, and no page is in view (Page Visibility
  on the event stream), subscribed devices get a notice with the event and the
  profile name — never chat text — rate-limited. Web Push straight from the
  host (VAPID and RFC 8291 encryption on `node:crypto`, no new dependency;
  keys and subscriptions mode 0600 under `~/.localharness/web-push/`), a
  service worker, a web app manifest and icons so the page installs on an
  iPhone's Home Screen (iOS 16.4+, HTTPS via `tailscale serve`), and an
  optional ntfy-style `--notify-webhook`. With `--auth-token-file`, a browser
  that opens `/` without the token gets a form to enter it (still a 401).
- **Artifacts you can see.** `artifact_publish` now publishes HTML pages,
  Markdown documents and SVG diagrams, and publishing the same workspace file
  again is the next version of the same artifact. A profile with
  `artifacts.enabled` gets a short system prompt block on when and how to use
  them. The VS Code chat lists the chat's artifacts (title, kind, version, time)
  with a sandboxed preview, open in the browser and save as, also in remote
  mode; the web page lists them in the sidebar and opens them in a new tab; the
  CLI prints one line with the address. The read-only server now binds
  loopback when `serverHost` is absent, serves `.md` and `.svg` without
  scripts, and is documented in SECURITY.md.
- **VS Code remote mode: one chat on several devices.** With
  `localharness.remote.url` (user settings; commands **Connect to Remote Host**
  and **Disconnect from Remote Host**) the extension starts no local session and
  becomes a client of a `localharness-web` on another machine, beside its
  browser tabs and a phone: same conversation, same approvals, the host's
  model, files and terminal. It speaks the host's browser protocol (page cookie,
  SSE stream, same-origin JSON posts), reconnects and redraws from the snapshot,
  queues messages typed during a turn and returns a refused one to the message
  box. Only one `http`/`https` origin is ever contacted, redirects are refused,
  and laptop-only features (Accept/Undo, local diffs and pickers, local
  transcript files) say they are off. Empty setting: nothing
  changes.
- **`localharness-web --auth-token-file <path>`: a shared token.** Off by
  default. With it every request, the page included, needs
  `Authorization: Bearer <token>` or the session cookie a browser gets by
  opening `/?token=<token>` once (redirected to `/` so the token leaves the
  URL); the file must be mode 0600, the comparison is constant-time, a refusal
  is a bare 401 and the token never reaches the command line or a log. The VS
  Code remote mode keeps it in the system keychain per host
  (**Set Remote Host Token**).
- **`artifact_publish`: HTML pages out of the workspace.** A profile with an
  `artifacts:` section (`enabled`, optional `directory`, `serverHost`,
  `serverPort`) offers a tool that copies a self-sufficient HTML page from the
  workspace to a host-computed path under `~/.localharness/artifacts/<date>/`
  and records it in `index.json`; verification re-reads the bytes and the
  index. With `serverHost` (one address, wildcards refused) the first publish
  starts a read-only server in the host process that serves only those pages,
  the index and a listing, with a Content-Security-Policy that blocks every
  remote fetch. Without the section nothing changes.
- **Memory: current state, imports, a snapshot index.** The memory stays
  local, one store per device. The session's index is a snapshot refreshed
  after every change and at each compaction; `memory import <dir>` loads Markdown memories with a front
  matter, `memory list` prints the index. The memory prompt now says that
  memories describe the current state and are replaced, not accumulated.
- **The plan in a dropdown on the VS Code top bar.** The `Plan` button sits to
  the left of `Transcript`, appears when the model files its first plan and
  carries its progress (`Plan 3/7`). The dropdown under it lists the steps with
  their ✓ / ● / ○ markers, the revision, and the reason the model gave for the
  revision — text the transcript carried and nothing showed. The plan left the
  transcript body: it is the state of the work, not a message, and it stayed
  true long after the turn that filed it had scrolled away. A plan filed while
  a turn runs opens the dropdown once; later revisions only light the button,
  and a plan replayed into a reopened chat never moves the view. The button,
  Escape or a click outside closes it. `check-webview.cjs` holds all of it.
- **The VS Code chat view opens on a starting page.** An empty view was a blank
  log with no hint of what to do next. It now offers the choice that was only
  in the toolbar before: the last six chats of this workspace, each with its
  title, its activity and its date, a button for the full list and one that
  puts the cursor in the box for the first message. The page is a view, not a
  chat: nothing is created by looking at it, and the first message — like any
  output at all, whatever order the host messages arrive in — replaces it for
  good. `check-webview.cjs` holds the three panes and that rule.

- **`model.chatTemplateKwargs`**: template variables sent with every request
  as `chat_template_kwargs`, for what a chat template reads under a name of its
  own.
- **`AGENTS.md` is read when a workspace has no `LOCALHARNESS.md`.**
- **`images:`: a profile can name a service that makes and edits pictures.**
  The browser composer gains an image mode — a wand beside the microphone,
  present only where the active profile declares the section. In that mode a
  message is a request to the image service: a description draws a new picture,
  a description with up to four attached pictures edits them. The request goes
  to an OpenAI-compatible image server (`/v1/images/generations`,
  `/v1/images/edits`; measured against stable-diffusion.cpp's `sd-server` with
  FLUX.2 klein 4B) and never through the chat model, so a profile whose model
  is text-only can still edit a photograph. The host reads the size to ask for
  from the attached picture's own header — its shape, at most a megapixel, on
  the model's 16-pixel grid — and removes the `<sd_cpp_extra_args>` block
  `sd-server` would read parameters from, so neither is the page's to decide.
  The result is written under the chat's private storage and shown in the
  conversation with a download link and *Edit again*; the page loads it through
  a `blob:` URL, so the CSP still names no image origin. The exchange is two
  new transcript events, `image_request` and `image_result`: a resumed chat
  redraws it from them, replay passes over both, and the model's history is the
  same before and after a picture. Chat mode only — in workspace mode a file is
  written by a tool the policy has ruled on, and this request does not pass
  through the policy. The service's health is probed with the model's and shown
  on the control before anyone waits for a picture.
- **`write_file` and `edit_file` change file content.** `write_file(path,
  content)` creates a file or replaces all of one, keeping an existing file's
  line endings (and succeeds without writing when the file already holds that
  content); `edit_file(path, old_string, new_string, replace_all?)` replaces one
  exact piece of text, refuses to choose between several matches, and falls back
  to whole-line matching that tolerates a wrong indentation. Both commit through
  the same transaction — Tree-sitter preflight, journalled commit and rollback,
  the post-change warnings, hash verification — and both are covered by the VS
  Code Accept/Undo review, the host commit of CLI and Web, post-edit diagnostics
  and workspace policy rules. The system prompt and the tail reminder name the
  file tools and leave the choice to the model.
- **`tools.commandTimeouts`: how long a command may run, said by the profile.**
  `defaultMs` is used when the model names no timeout and `maxMs` is the most
  it may ask for (60 s and 600 s when the profile says nothing, up to an hour);
  `commands` maps
  text to look for in a command line — `"ng build": 600000` — to the least time
  a command containing it is given, whatever the model asked for. On
  27 September an Angular build that needs three to four minutes was killed at
  the 120 s the model had chosen, and three builds cost twelve minutes of a
  fifty-two minute run. A command killed below the ceiling now also says how
  far `timeoutMs` can be raised.
- **`model.contextSize`: the context window of an endpoint that reports none.**
  llama-server states its `n_ctx`; a hosted OpenAI-compatible API states
  nothing, and without a size the context gauge and the stop before the window
  overflows had nothing to measure against. In the
  transcripts up to 2 October a remote profile with the handoff enabled sent
  prompts of up to 650,000 tokens — 287 million prompt tokens in 27 turns, two
  thirds of them in requests above 400,000 — and never handed a context over.
  A profile can now declare the window. When the endpoint reports one as well
  the smaller is used, so a declaration can also keep a very large window to
  the part of it worth paying for.
- **A blocking warning for a relative import that resolves to nothing.** When
  an edit makes a JavaScript or TypeScript file import `./x` or `../x` and no
  file answers to that path, the file edit says so at once (`unresolved_imports`)
  and the turn cannot close as completed until the file exists or the import is
  corrected. Only imports the edit introduced are checked, and anything that
  could plausibly answer one — another extension, a folder, a platform suffix —
  counts as resolved.
- **A new Web chat.** Answers are rendered as Markdown — headings,
  lists, task lists, tables, quotes, links and display math — by a parser that
  produces data and a renderer that builds elements one by one, so the page
  still has no `innerHTML` and model output still reaches the DOM only as text
  nodes. Code blocks are syntax-coloured for twenty languages and carry a copy
  button; while an answer streams, only the block still being written is
  rebuilt. Each turn groups its reasoning (collapsed, with how long it took),
  tool cards, answer and measurements under one avatar, with copy and read-aloud
  actions; user messages are bubbles with copy and edit. The top bar shows the
  profile as a model picker with the model the endpoint actually serves, its
  context size, capability chips (vision, dictation, voice, local / private
  network / cloud) and a ring for how full the context is. The sidebar groups
  the history by day, searches it, and deletes with a two-step control. A
  settings dialog holds theme (system, dark, light), text size, language
  (Italian and English, from the browser by default), the send key, the voice,
  and the session's tool and SSH policies. Recording shows a live input level
  and can be discarded; Esc stops a turn, Ctrl+Shift+O starts a new chat.
- **Answers read aloud without a speech service**: when the profile has no
  `speech:` section, a voice installed on the device reads answers through the
  browser's speech synthesis — on-device voices only, so nothing is sent
  anywhere. The spoken text is prepared by the same rules as the host's, and
  what cannot be read (code, tables) is announced in the voice's language.
- **Vision noticed as it changes**: the web host re-probes its endpoint every
  30 seconds while idle and on demand (`POST /api/probe`), reports the served
  model and whether the transcription service answers `/health`, and checks a
  message with photos against a fresh probe, refusing it with
  `code: vision_unavailable` when the model cannot see.

### Changed
- **Large `git_diff` results become bounded file summaries.** Above 32 KiB, multi-file diffs list numstat totals and per-file counts, including renames and binaries, while single-file diffs keep the 96 KiB text cap.
- **Turn guards are shared by every host.** `TURN_GUARDS` now supplies the
  repeated-call, generation, retry, self-correction, tool-result and read_file
  limits instead of numeric profile values. Old `agent` and `editing` sections
  and `model.maxOutputTokens` are retired: old files still load, their values
  are ignored and reported, and the user's YAML is not rewritten. Automatic
  context handoff is armed without a profile section and derives its token
  trigger from the current server window (the window minus the output allowance
  and a 4% reserve, never below half the window). Each request's `max_tokens`
  uses the same window-derived output allowance; an unknown window keeps 8,192.
  The automatic style is `compact` (30% recent context, 10% restore), while
  `/compact` is unchanged. A failed automatic handoff is a cancellation, not a
  declined compaction.
- **Fewer questions for harmless removals.** Under an allowed terminal `rm` of
  single files in the workspace, of directories a build recreates (`node_modules`,
  `dist`, `build`, `__pycache__`, `target`, `.cache`, `coverage`…) and of scratch
  space below `/tmp`, `/var/tmp`, `$TMPDIR` or a `mktemp` variable no longer asks.
  Recursive removal of anything else, `xargs rm` and removal outside the
  workspace still do.
- **Destructive command lines are confirmed even when the terminal is
  allowed.** Under `terminalPolicy: allow` or VS Code's Allow ("Approve for
  me"), `rm -r`/`-f`, removal of a path outside the workspace, `git reset
  --hard`, `git clean -f`, `find -delete` or `-exec rm`, `dd of=`, `truncate`,
  `mkfs` and the partition and wipe tools (PowerShell and cmd spellings too)
  now ask first. New `tools.destructiveCommands` (`ask` by default, `allow`,
  `deny`) and `tools.destructiveCommandPatterns` (more command text); neither
  is a session mode. A run without a person refuses what it would ask: a
  profile for unattended runs that must delete says
  `destructiveCommands: allow`.
- **VS Code's Allow admits MCP tools their server declares read-only.** Allow
  set file writes and the terminal but left MCP to `mcpPolicy: ask`, so even a
  read-only search asked. The MCP client now reads
  `annotations.readOnlyHint`, carried as `ToolSpec.readOnlyHint` (never
  `readonly`), and a new `tools.mcpReadOnlyPolicy` rules those tools; absent,
  they follow `mcpPolicy`, and Allow sets it to `allow`. A `deny` in
  `mcpPolicy` still refuses them. The server has to declare the hint.
- VS Code: `localharness.remote.url` is an override of `config.yaml`; empty,
  it leaves the file in charge. **Disconnect from Remote Host** says where
  to remove a host that comes from `config.yaml`.
- **One word per concept in the three hosts.** Session permissions have the same
  four modes in the CLI, VS Code and the web page — **Profile**, **Ask**,
  **Allow**, **Deny** (VS Code had two); a new VS Code chat still starts on Allow
  or Ask, as before, and Ask/Allow there cover file writes and the terminal,
  while MCP stays as the profile says.
- **First run says what is missing.** Without a configuration file the CLI, VS
  Code and the web page say so and name the built-in endpoint, instead of only
  "server not reachable".
- **`/help` in five groups** (Chat, Model and profile, Tools and permissions,
  Memory and context, Diagnostics), generated from the one command reference;
  the web composer says that `/` lists the commands.
- `localharness --version` and `localharness-web --version`; VS Code
  **LocalHarness: Open Configuration File** (offers a minimal file when none
  exists).
- The web chat marks a compaction or a context handoff in the conversation, as
  VS Code and the CLI already did.
- The last Italian words in the terminal and in the context meter are English.
- **A `deny` in the profile holds under every session mode.** `/permissions
  allow` or `ask` in the CLI, and the permission selector of the web host
  (which every remote device shares), loosen only what the profile asks
  about; a `deny` for file writes, terminal or MCP stays. A `deny`
  session still tightens everything.
- **Session modes last for one chat on one profile.** Permission and SSH
  modes go back to the profile with a new or reopened chat and a profile
  switch, with a notice, in the CLI and on the web host. Before, an "Allow for
  this chat" clicked on a phone stayed on for every later chat and profile
  until the host restarted.
- **CLI `/undo` is refused when file writes are denied**, by the profile or
  by `/permissions deny`, like the web host's Undo.
- **VS Code previews a local Markdown artifact as escaped text**, like a
  remote one, instead of the editor's Markdown preview, which loads `https`
  images: opening an artifact sends nothing out.
- **Phone notifications with VS Code remote connected.** The extension's
  remote mode reports its presence like the web page: it counts as watching
  only while the VS Code window has the focus and the chat view is visible.
  Before, a connected editor kept every notification from the phone.
- **`localharness-web --resume-last` falls back instead of failing.** A
  remembered chat that exists but cannot be reopened prints a warning and
  opens the newest other chat, else a new one; the service no longer exits
  with an error and restarts until systemd gives up. `--resume <id>` still
  exits with 1 when the chat does not open.
- **The CLI speaks English.** The prompt is `You ›`, the recording question
  `Record this chat? [y/N]` (the Italian answers still count), and an unknown
  command, an unavailable diff and a plan update are reported in English. The
  web page keeps its own Italian translation.

- **`/undo` in the CLI is refused when file writes are denied** (profile or
  session deny), like the web host's Undo: an undo writes files.
- **`web_search` needs nothing configured.** The built-in engines read the
  no-JavaScript result pages of DuckDuckGo and Brave Search through the same
  guarded transport as any fetch. The result names the engine that answered;
  rate limiting is backed off, and a profile's `web.search` setting is refused
  with a message that says to delete it.
- **A turn is no longer stopped for how many calls it makes.** The old
  `agent.maxToolDepth`, `agent.maxReadOnlyDepth` and `agent.turnCost` settings
  are retired; old values are ignored and reported through `retiredKeys`.
  The remaining loop guards are consecutive failures, the same call repeated
  and too many calls in one message. A running process is bounded by those
  guards and Stop.
- **The identical-call guard is fixed at 20.** Re-running the same test command
  after each fix is the ordinary rhythm of a coding turn, and the count already
  restarts when the workspace changes. The retired `agent.maxIdenticalCalls`
  value is ignored and reported through `retiredKeys`.
- **The web tools are always on.** Both are built for every profile and admitted
  without a prompt. `web:` only controls `allowPrivateNetwork`; the session
  permission modes do not change the web tools, and a workspace policy file with
  `unstructuredTools: deny` still denies them for that project.
- **`web_fetch` returns Markdown, in parts.** It returned every text node of
  the page on one line each, up to 120,000 characters, with no link addresses:
  the navigation came first, code blocks lost their line breaks, and a page was
  a dead end because the model could not see where its links led. It now keeps
  headings, lists, table rows, fenced code blocks with their whitespace and
  language, and links resolved to absolute addresses; leaves out navigation,
  sidebars, the page footer and `hidden` content, narrowing to `<main>` or
  `<article>` when one carries the page (on the Node.js `zlib` reference that
  is 14,845 characters that no longer precede the text) and saying how much was
  left out — `full: true` returns it all; and hands over 20,000 characters at
  a time (`max_chars`), ending on a line break, with the `offset` that reads
  on. A later part is cut from the copy already fetched, without a second
  request; a call from the start always asks the server again. Feeds and other
  XML are read element by element.
- **`web_fetch` transport.** Responses are requested and inflated as gzip or
  Brotli, with the byte cap counted on the decoded stream; text is decoded with
  the charset the header, a byte-order mark or the document declares instead of
  always as UTF-8, which turned every accented letter of a windows-1252 page
  into U+FFFD; `text/*`, `+json` and `+xml` types are accepted; `text/markdown`
  is asked for first. The timeout is now the caller's budget by the clock from
  the first packet: requests no longer go through Node's shared connection
  pool, whose five-second socket timeout ended a slow connection early while
  the error reported the configured fifteen. A 401 or 403 says that retrying
  will get the same answer.
- **The dependency audit blocks on what ships and reports the rest.** `npm run
  check-audit` fails the run for an advisory in a production dependency and
  lists advisories in development dependencies without failing it.
- **Dependencies.** yaml 2.9.1, vitest 5.0.3, vsce 4.0.0 and
  `actions/checkout` 7.0.1, plus the compatible fixes `npm audit fix` offered
  (eighteen advisories down to nine). Dependabot no longer proposes four
  updates that would have broken the build or the package: `web-tree-sitter`
  0.26 and later loads none of the nineteen shipped grammars, `@types/vscode`
  above `engines.vscode` makes vsce refuse to package, `@types/node` has to
  stay at the oldest supported Node, and TypeScript 7 is a migration.
- Chat transcripts and RunEventV1 records now use a privacy-protective fixed
  256 MiB cap per directory at host startup. The oldest JSONL files are pruned
  first and the newest three in each store always survive; the former
  `transcripts.maxTotalBytes` profile setting is retired.
- **Each app is laid out as a small program**: entry points stay at the top of
  `src/` — so `dist/main.js`, `dist/index.js`, `dist/client.js`,
  `dist/extension.js` and `dist/webview.js` keep their paths — and the rest
  moves into folders by concern: `host/`, `page/`, `voice/` for the web app
  (`client.ts` is now `page/main.ts`, and a test keeps the page free of host
  code); `chat/`, `terminal/` for the CLI; `view/`, `lsp/` joining `chat/` and
  `webview/` in the extension.
- **One Markdown renderer for the web page and VS Code**: the parser, the
  code highlighter and the DOM renderer moved out of the web app into
  `@localharness/markdown`, a leaf package with no dependencies. The VS Code
  webview now draws answers with it — headings, lists, task lists, quotes,
  tables, links and coloured code instead of fenced code and bold alone — in
  the editor's theme, with its copy button still going through the host. The
  webview bundle grows from 32 KB to 60 KB minified; the web page bundle is
  unchanged, because browser bundles take the package from its source.
- **The web page is modules, tested in a real DOM**: the 3,188-line
  `page/main.ts` is twenty modules under `core/`, `conversation/`, `chrome/`
  and `composer/`, wired once by `main.ts`. The page's tests no longer search
  its source for lines of code: `tests/page/` loads the served markup into
  happy-dom (a dev dependency), answers `fetch` as the host would and drives
  the page — and boots the built bundle itself.

### Removed
- **Profile turn sections are retired without rewriting user files.** The whole
  `agent` and `editing` sections and `model.maxOutputTokens` are ignored and
  named once through `retiredKeys` and the startup notice. Existing YAML is not
  rewritten or cleaned up; interface session changes neither remove those
  entries nor write new ones. The effective response allowance and handoff
  threshold now come from the shared automatic limits.
- **Turn-cost and sampling controls are removed.** `agent.turnCost`,
  `model.topK`, `model.topP`, `model.repeatPenalty`, `model.repeatLastN`,
  `model.dryMultiplier` and `model.preserveThinking` are retired. Request
  bodies keep only `temperature` when it is configured, plus `reasoningEffort`
  and `chatTemplateKwargs`; a minimal profile sends no sampling parameters.
  Old configurations still load and name these keys through `retiredKeys`, and
  old transcripts containing `budget_cost` remain readable and renderable.
- **Long-running process tools depend only on the host.**
  `tools.backgroundProcesses` is retired: the process tools are offered when
  the host supplies a process manager and omitted otherwise, with no profile
  switch. `web.fetch` is retired too; fetch retention and transport limits are
  fixed constants rather than profile settings.
- **Memory code indexing and vector search are removed.** `codebase_search`,
  `localharness memory index`, `memory.codeIndex` and `memory.embeddings` are
  gone. The two settings are reported through `retiredKeys`; existing databases
  keep their old vector and index tables untouched and memory search remains
  full-text.
- **The web-host chat receiver is removed.** `webHost.mirror`, the
  `--mirror-*` options, the `/api/mirror` routes and the page's «other devices»
  panel are gone. Old options are ignored with a startup warning, and old saved
  copies are left untouched on disk. This supersedes the preceding sender
  removal entry's note that receiver storage remained.
- **Chat mirror sender is removed.** The root `mirror:` section,
  `LOCALHARNESS_MIRROR_*` variables, CLI `--mirror-to`, `--mirror-token-file`,
  `--mirror-host`, `--mirror-redact`, `--no-mirror`, `/mirror` (including its
  `/remote` alias), and the VS Code `localharness.mirror.*` settings and controls
  are retired. Old sender settings and options are ignored with a startup notice;
  the `remote:` mode and receiver `webHost.mirror` storage remain.
- **Consultation is removed.** `consult_expert`, every `consult:` form
  (command, profile, editor and abstract preview), and the consult-only text
  scanner and vocabulary are gone. `consult`, `privacy.blockedTerms`,
  `privacy.allowedTerms` and `privacy.onFinding` are reported through
  `retiredKeys`; `privacy.dataClass` and `privacy.clientRoots` remain.
  Conversation encryption and migration remain. Existing on-disk consultation
  records are not deleted or migrated.
- **Profile delegation and the Anthropic provider are removed.** `delegate_task`,
  the `delegate:` section, `tools.delegationPolicy`, worker loops and
  `packages/provider-anthropic` are gone. Old configuration keys are reported
  through `retiredKeys`; an inactive `provider: anthropic` profile does not block
  another profile, while selecting it reports `this profile uses a provider
  LocalHarness no longer supports`. Existing transcripts with `delegate_task`
  still validate and replay.
- **The integrated browser is removed.** The tool catalogue, host session lifecycle, configuration section and smoke tests are gone. A complete legacy `browser` section and `tools.browserPolicy` are ignored with a startup warning through `retiredKeys`; existing transcripts with retired browser calls still validate and replay as generic tool calls. `web_search`, `web_fetch`, artifacts and the web UI are unchanged.
- **The desktop application is removed from the source tree and installers.** It is no longer built or installed. An application already installed on a machine is not uninstalled automatically; uninstall it through the operating system (for example, Windows Settings > Apps > Installed apps, or the application's uninstall command).
- **Language-server model tools are removed.** The catalogue no longer offers LSP navigation, symbol or rename operations, and `tools.extendedCodeIntelligence` is retired. `LspBridge` now serves only automatic post-edit diagnostics; `lsp.servers`, server startup and `--lsp-doctor` remain. Old transcripts stay readable. No new rename execution or undo path is added: legacy rename undo is not available, and a change without saved snapshots is reported as not reversible.
- **Removed the dependency and change-impact tools.** The catalogue no longer offers `get_dependencies` or `analyze_change`. Existing transcripts with those calls still validate and replay as generic tool calls. The four read-only Git tools stay.
- **Removed the `search_text` conceptual fallback and the unused `boundedParallel` helper.** Literal and regular-expression search keep their existing filters, limits and results.
- **The experimental context and turn controls are removed.** Context epochs,
  catalogue routing, observation projection, stagnation ceilings, progress
  nudges and the final tool-less generation, and the fixed tail reminder are
  gone.
- **Retired settings are ignored instead of rejected.** `agent.maxToolDepth`
  and `agent.maxReadOnlyDepth` are no longer unknown keys. When present, all
  eleven retired settings (`agent.contextEpoch`, `agent.toolRouting`,
  `agent.observationProjection`, `agent.stagnation`, `agent.progressNudge`,
  `agent.reanchorPolicy`, `agent.maxToolDepth`, `agent.maxReadOnlyDepth`,
  `browser`, `tools.browserPolicy` and `tools.extendedCodeIntelligence`) are
  ignored with a startup warning and can be deleted.

### Fixed
- **`localharness run` now composes `@` mentions like a session.** Text files
  are appended as fenced blocks, and cited images reach vision servers as
  `image_url` parts; text-only servers visibly skip them. Attached and skipped
  mentions are reported on stderr and in optional RunEventV1 message metadata,
  with paths, measurable sizes and reasons, never image data URLs. Unreadable
  paths remain prose, and `run` leaves MCP mentions as text because it has no
  MCP runtime.
- **Retired-key notices reach the CLI, web startup and diagnostic report.** The
  CLI prints the warning once without requiring `verbose`; the web page gets it
  once after `bootstrap`, with no duplicate on reconnect. The diagnostic report
  puts the same notice in `config.retiredKeys`, or `none` when no key is retired.
- **Read-only hand-offs now require writing before more reading.** The write-first instruction covers changes, documents, plans, reports and answers, with open points marked unverified; manual `/compact` remains user-led.
- **A cleared plan now retires earlier reminders in the provider context.** The empty-plan reminder names its revision and says previous plan reminders no longer apply, without moving the old reminder.
- **Repeated host-commit failures and skips are reported once per session and workspace.** The notice resets after a successful commit and is shared by all three verified mutation tools.
- **read_file alternates an unchanged repeat pointer with the full text.** The pointer no longer includes a request number and explains how to recover the content; changed and truncated copies follow the same cycle.
- **search_text automatically retries regex-looking literal misses in the same call.** The fallback uses the same filters, limits and regex time budget, and reports whether it found matches.
- **Context handoff notes now include a map and host-counted read history.** The note budget scales with the context window, and repeated read-only contexts direct the next context to change only the files required by its next step.
- **Compact hand-offs shrink the retained tail and files instead of stopping an automatic turn when the replacement exceeds the estimated context budget.**
- **An edit of an already-generated picture is declared generated, not
  composite.** "Edit again" on a picture the web host drew — or an attachment
  that already carries the IPTC `trainedAlgorithmicMedia` mark — wrote
  `compositeWithTrainedAlgorithmicMedia`, although no photograph entered the
  result. The host now reads the mark from the attachment's XMP (a PNG iTXt or
  tEXt chunk, a JPEG APP1 segment, no new dependency) and keeps
  `trainedAlgorithmicMedia` when every attachment is already model-made; a
  photograph among them still gives the composite label.
- **The web page shows the recorded reasoning.** With `transcripts.reasoning:
  true` the `assistant_reasoning` events reached the transcript, and a reopened
  chat draws them. It now shows a closed **Reasoning** block (*Ragionamento*),
  opened on a click,
  with the first 2,000 and the last 4,000 characters of a longer one and the
  number left out, and a note when the record itself was cut. Live, the block
  that streamed is not drawn a second time.
- **A timeout or a Stop kills what the command started, not only the shell
  (Linux, macOS).** `run_command` and the background processes start their
  command in a process group of its own and kill the group: SIGTERM, then
  SIGKILL after one second. Before, the shell died and its children kept
  running: a Python build at forty threads outlived a 120 s timeout by four and
  a half minutes. A host that exits, or dies of SIGHUP, SIGINT or SIGTERM with
  no handler of its own, kills the groups still running. What a finished
  command left behind on purpose (`server > log 2>&1 &`) is not touched.
  Windows is unchanged: `taskkill /T` already ended the tree.
- **`run_command` no longer pays seconds for a footprint it cannot take.**
  Where git names more than 4,000 changed or untracked paths (a folder of many
  repositories with logs nobody ignores), the first 4,000 were stamped one by
  one before and after every command, for the answer "not tracked": 1.7-1.8 s
  per command measured in such a folder, 2.9 s in the session that found it.
  Git is now asked first, with four repositories at a time; past the limit
  nothing is stamped, no second photograph is taken, and the directory is left
  alone for five minutes. The same `true` costs about 0.4 s once and 5 ms
  afterwards; where the footprint can be taken, stamps run in parallel
  (0.51 → 0.38 s with 3,659 named paths).
- The standalone executable printed `localharness unknown (build …)` for
  `--version`, in the support report and in a run's manifest: it has no
  `package.json` beside it. The build now writes the version into the bundle.
- VS Code in remote mode no longer needs every local profile to be valid: it
  reads only the machine sections before connecting.
- **VS Code: "Support Report" is "Show Support Report"**, and the extension
  README no longer calls web search and fetch opt-in: they run unless
  `tools.webPolicy` says otherwise.
- **One oversized tool result no longer costs the conversation.** A result
  larger than the shared share of the context window
  (`TURN_GUARDS.toolResultContextShare`, 0.2) enters the conversation with its
  head, its tail
  and a note on how to get the rest, and `read_file` reads at most that much
  at a time. When the provider still refuses a request for its size, the
  results no model has read are cut to what the window has room for and the
  same request is sent again, before any context handoff. The transcript keeps
  every complete outcome; a `tool_result_capped` event records each cut.
- **`await_process_output` waits as long as it is asked to**, up to
  `tools.commandTimeouts.maxMs` instead of a fixed 120 s, and a wait that ends
  while the process is still running reports "still running" instead of a
  failed call.
- **A turn no longer ends on a background run nobody read.** Before a turn is
  recorded as completed, the model is told once of every `start_process` it
  never read, awaited or stopped.
- **`tools.shell: auto` is bash wherever bash exists**; `/bin/sh` only without
  it. Process substitution and the other bash forms models write no longer
  fail under dash.
- **VS Code: "Approve for me" is visible and does not follow a profile
  switch.** A call admitted by the chat's preset over a profile that asks is
  recorded as such and marked in the chat, and a switch to a profile that asks
  puts the chat back on "Ask".
- **`localharness run` registers the background-process tools** whenever its
  host supplies a process manager, like the chat surfaces.
- **A long prompt no longer ends as a stalled provider.** llama-server sends
  the response head of a streaming request only after the whole prompt is
  processed, and Node's fetch gave up after undici's default 300 s: any fresh
  prompt beyond ~90K tokens at ~300 t/s failed with `PROVIDER_STALLED`. The
  chat request now waits up to 30 minutes for the head and 10 minutes between
  body chunks.
- **A host reminder no longer breaks the provider's cached prefix.** The plan
  reminder was sent at the tail of every request, outside history, so it moved
  each time and a recurrent model had to roll back to an older checkpoint. It
  now keeps the position it was first sent at; a new one is issued when the text
  changes or after 16 generations. The prompt only grows at the tail.
- **Opening VS Code no longer leaves a chat behind.** `ChatSession` appended
  its `chat_profile` line in the constructor and the writer wrote what it was
  given, so every window that opened the chat view created a transcript of a
  conversation that never happened. With no message to title it, the history
  list fell back to the filename stamp and the menu filled with chats named by
  a date. The line is held now and written by `ensurePrologue()` immediately
  before the first event a turn produces: a chat that exists on disk still
  opens with its provenance and is the file it always was, while one that is
  only looked at leaves nothing. A chat reopened under the profile it already
  has writes nothing at all. `firstChatTurn.test.ts` proves open-and-close
  leaves no file, and fails when the line goes back to the constructor.

- **A request the provider refuses for its size no longer ends the chat.**
  The handoff trigger is compared with the usage of the last generation, and a
  tool batch can add more than that left of the window — one `read_file`
  returns up to 96 KiB. The next request was refused, the turn stopped as
  `context_exhausted` even when the automatic context handoff is available, and every
  later turn was refused the same way because the history was unchanged
  (reproduced on 8 October: three turns in a row, no handoff). The refusal now
  hands the context over (`reason: "provider_rejected"`, with the provider's
  own count in `requestTokens`). The note is asked against the history the
  provider last accepted, with the results it never took stood in for by their
  status; the handoff message names those calls and their sizes; a request no
  model has read is carried whole instead of cut to 2,000 characters; and for
  the rest of that turn results are taken one call per generation, so each is
  followed by a measurement. A pressure handoff whose request for the note is
  refused takes the same route instead of falling back to the host's facts.
  Against Qwen3.6-35B-A3B on a 32k window, three reads of 39 KB in one batch:
  without the note the fresh context asked for the same three again and was
  refused five times; with it, one handoff and the task done in 69 s. Still a
  stop: no handoff left in the turn, no window known, or a fresh context that
  is refused as well.
- **A tool's refusal is no longer answered as a malformed call.** The loop
  took every `INVALID_ARGS` for arguments that could not be read, told the
  model they were "malformed or truncated" and to "retry with the same tool",
  and cancelled the rest of the batch. Of the 20 such failures on record up to
  2 October only 4 were broken JSON; the other 16 were a tool that had read its
  arguments and said exactly why it would not run — 14 of them `run_command`
  turning away a file write or another shell's syntax. The recovery now fires
  only when the arguments could not be parsed. `run_command` and
  `start_process` answer a command they turn away with `COMMAND_REFUSED`, and
  `search_text` answers a path that is not there with `ENOENT`.
- **A command that asked for more time than the profile allows is told so.**
  Of the 68 command timeouts in the transcripts up to 2 October, 39 had asked
  for 600000 ms, were silently given the 300000 ceiling, and were sent again
  with the same 600000. The message now names the ceiling, says that asking
  again changes nothing, and points at a background process or smaller steps.
  The built-in ceiling is ten minutes instead of five: it is what models ask
  for, and a profile that wants less says so in `tools.commandTimeouts`.
- **`update_plan` no longer refuses a plan over the length of a title.** 23
  calls on record failed with `INVALID_PLAN`, nearly all for a title of 201 to
  288 characters, and the model answered by sending the plan again. A title is
  now brought to one line of 200 characters and the answer says how many were
  cut. A plan may hold twenty items instead of twelve.
- **Command output reaches the model as text.** Test runners that colour their
  output into a pipe handed the model `[31m[1mAssertionError[22m`; the
  terminal's colour and title sequences are removed from what the model reads.
  So is the frame Windows PowerShell 5.1 puts around a native program's first
  stderr line once a command redirects it — `py : ....`, a source excerpt, and
  `FullyQualifiedErrorId : NativeCommandError` over a test run that passed. It
  was on 154 recorded results, one command in twelve; the line the program
  wrote is kept, and a frame that is not exactly that shape is left alone.
- **A workspace that is no longer there says so.** With the workspace on an
  unplugged drive every tool answered `ENOENT ... realpath 'D:\'`, five calls
  in a row in one turn. The error is now `WORKSPACE_UNAVAILABLE` and tells the
  model that no call can succeed until the folder is back.
- **`Set-Content` and `Out-File` to a file that is not source are left alone.**
  The guard that keeps the shell from rewriting workspace files turned away a
  formatter's output piped to `$env:TEMP` to be diffed. The content cmdlets
  now follow the rule redirection and `Tee-Object` already had: outside the
  workspace, in build output, or ignored by git, the write goes through.
- **`read_file` serves the file again after a context handoff, under every SSH
  policy.** In VS Code the tool set is two catalogues behind one wrapper, and
  the wrapper passed `forgetConversation` to the blocked one only. A chat on
  `SSH: allow` read through the other, which went on answering "byte-identical
  to the copy already returned" about text the fresh context no longer held —
  fourteen times in one run of 27 September, until the model patched from
  memory. Both catalogues are told now.
- **A handoff note that is not a note is not handed over.** With tools
  withheld a model that goes on working answers with the text of a tool call,
  and that text became "the next step" of the fresh context. A note carrying
  tool-call markup, or none of the headings asked for (in any language), is asked for once
  more and then replaced by the host's own facts (`noteRejected` on the event
  says why). The handoff message now also carries the last plan, and lists
  files that changed while commands ran apart from the ones a tool verified.
- **`run_command` turns away the other ways PowerShell writes a file.** Only
  four cmdlets were refused, so a model whose patch had failed used
  `echo "..." > file` — UTF-16 under Windows PowerShell 5.1, a source file full
  of NUL bytes — and then `Remove-Item`. Refused now: `>` and `>>` into a file
  (`2>&1` and `> $null` are not), `Tee-Object` to a file, the `[IO.File]`
  writers, and `Remove-Item`, `Move-Item`, `Rename-Item`, `Copy-Item` and their
  aliases on a workspace path. Build output, paths git ignores and paths
  outside the workspace stay free, for a redirection as for a deletion: a log
  sent to the temp folder corrupts nothing. `start_process` applies the same check, and
  the refusal names the three file tools to use instead.
- **Repeating a failed call no longer ends the turn.** The first identical
  repetition stopped the turn; three turns in five of the same run closed that
  way and needed a human to type "continue". The repetition is now answered
  without running — `REPEATED_FAILED_CALL`, quoting the failure the first attempt
  got — and counts towards `TURN_GUARDS.maxIdenticalCalls` and
  `TURN_GUARDS.stopAfterRepeatedFailure`, which are what stop it.
  That answer is given only where it is true that the call would fail the same
  way: a command, an MCP call or a fetch is run again however it failed — a
  build killed at its timeout passes on the second run — and once any of them
  has run, or any outcome has reported changed paths, earlier failures are
  forgotten, so a patch refused before `npm install` or a formatter is tried
  again after it.
  Reading or awaiting the output of a running process is no longer counted
  as a repeated call at all: re-arming the watch is how those tools are meant
  to be used, and at six two-minute waits a twelve-minute build ended the turn.
- **The end of a long command output is kept.** `run_command` kept the first
  8 KB of each stream and dropped the rest, which for a build or a test run is
  the progress log without the errors and the summary. It now keeps the first
  2 KB and the last 6 KB and says how much of the middle was dropped.
- **A Stop pressed while a command was being set up is honoured.** The abort
  listener was attached after the process was spawned, so a Stop that arrived
  between the last check and that line raised no event and the command ran to
  its end. The signal is now checked again before the spawn and when the
  listener is attached.
- **A file nobody had open is no longer certified clean in VS Code.**
  Diagnostics were read in the instant the document was opened, before any
  provider had looked at it, and an empty list was reported as an answer: a new
  file with three imports of files that do not exist came back `clean`. The
  read now waits, bounded, for a provider to report, and says `unknown` when
  none does.
- **The command footprint works in a folder of repositories.** What a command
  changed is read from `git status` wherever git is available: it no longer
  goes blind past 4,000 files, and no longer names build output and caches git
  ignores. Paths of a command run in a subdirectory are reported relative to
  the workspace, not to that directory.
- **An answer cut at the output token limit is no longer a completed turn.**
  A provider that hits its output allowance returns no tool calls, and the
  turn recorded that as `completed` whatever the text looked like: on
  27 September a 30 KB analysis ended mid-sentence, after 3.1 million prompt
  tokens, as a success. `finish_reason=length` with no tool calls now stops the
  turn as `output_truncated` (a failed run, exit 14), the partial answer stays
  readable, and every surface shows why it stopped.
- **`search_text` no longer reads files it is about to skip.** The 1 MiB cap
  was checked on the buffer after reading the whole file, so a search at the
  root of this repository read 128 MB — 1.08 GB when `release/` was not
  excluded — to scan about 600 small files, executables and installers
  included; the discarded bytes counted against no budget. The size now comes
  from `stat` first, in `search_text`. An `exclude`
  pattern without a `/` also prunes the walk: a directory it names is not
  entered, so a subtree the search would discard no longer spends the 20,000
  entry budget. The result reports `directoriesExcluded` beside
  `filesExcluded`, and the absence hint names both.
- **A network blip no longer ends the turn.** Any provider failure stopped the
  turn at once, verified work included, and Node's fetch reports a refused
  connection, a dropped socket and a stream silent for five minutes all as a
  bare `TypeError`. The provider now names them `PROVIDER_NETWORK` and
  `PROVIDER_STALLED`, and together with HTTP 429/502/503/504 they are retried
  with the identical request after 2 s, 8 s, 32 s. The shared turn guard
  `TURN_GUARDS.providerRetries` (3) counts retries in a row; each is a
  `provider_retry` transcript event, not a continuation, so a resumed chat
  replays nothing that was never said. A Stop during the wait cancels.
- **SECURITY.md said Dependabot covered npm and GitHub Actions; no
  configuration existed.** `.github/dependabot.yml` now does, weekly, with
  minor and patch bumps grouped.
- CI no longer cancels a run on `main` when another push arrives, only on pull
  requests, so every commit on `main` is verified to the end; and it runs the
  known-answer battery (`test:kat`), which needs no model and takes about
  fifteen seconds.
- **A repetition loop no longer ends the turn.** The loop guard aborts a
  generation that repeats itself verbatim, and core could retry it from clean
  history, but no host passed the retry allowance, so the CLI, the web chat and
  the editor all ended the turn on the first loop. All eleven aborts in the
  field transcripts were real loops (a paragraph of reasoning four times over,
  800 empty `+` lines in a patch), and none was recovered. The shared turn guard
  `TURN_GUARDS.degenerateOutputRetries` (3) reaches every host:
  the looping output is discarded and the model is asked for a smaller step.
  The allowance counts loops in a row, as documented: a generation that
  completes restores it, so a second loop twenty generations later is retried
  too instead of ending the turn.
- **Photos could never be attached in the Web chat.** The page
  decoded a picked image through a `blob:` URL while its CSP allowed
  `img-src data:` only, so every photo failed with "EncodingError: Loading
  error". The CSP now grants `blob:` images, the page decodes with
  `createImageBitmap` first, and an image is shrunk until it fits under the
  host's 4 MiB limit, which silently dropped larger ones.
- A local profile learned whether its model could see only at startup: a vision
  model started later was never noticed, and a text model started after a
  vision one failed the next turn with a photo.
- The web host's request timeout is two minutes instead of thirty seconds, so a
  phone on a weak uplink can finish uploading its photos.
- **A photo is sent at the pixels a vision model uses**: besides the 1600 px
  edge, a picked image now fits a 1280×28×28 pixel budget (≈1.0 MP, what
  Qwen-VL resizes to on the server). A 1208×1600 phone photo leaves at
  870×1153, about a quarter of the bytes — the difference between a turn that
  answers and one that hangs on a poor uplink.
- **The idle capability probe runs only while a page is watching**: a web
  host with no tab open no longer asks its endpoint every 30 seconds what it
  serves (about 2,900 requests a day to a cloud profile); a page that
  connects gets a fresh probe, and concurrent callers share one probe.
- Web artifact downloads are streamed from disk instead of read whole into
  memory, and a decision id with a broken percent-escape answers 404 instead of
  500.
- The test suites no longer write journals, transcripts and run contracts into
  the real `~/.localharness`: the test setup now redirects the home directory
  as well as the temp directory, in every workspace.

- **Automatic context handoff**: near the window limit
  — after a tool batch, instead of the `context_exhausted` stop, or at the start
  of a turn — the model writes a short note with no code in it, and the
  conversation continues in a fresh context holding that note plus the
  requests and changed files the host recorded. `read_file` forgets its repeat
  pointers, so files are read again rather than remembered. Recorded as a
  `context_handoff` transcript event that replay honours; headless runs now
  learn `n_ctx` and count handoffs in their manifest.
- **`read_file` changed-lines answers**: re-reading a file that changed a
  little since the copy already in the conversation returns only the changed
  regions, numbered as they are now.
- **GPU editing suite** (`node test/kat-gpu/run.mjs --suite editing`): CRLF
  edits, a wholesale CRLF rewrite, a large-file fix and a multi-module job
  across a context handoff.

- **Voice input in the Web composer**, behind a new optional
  per-profile `transcription:` section naming a whisper.cpp server. The page
  records, decodes and resamples to 16 kHz mono WAV itself — one path for
  webm/opus and for Safari's mp4/aac — and uploads through the host, which
  forwards the bytes without ever writing them to disk. The transcript lands in
  the composer for review instead of being sent, the recorder stops at the
  profile's `maxSeconds`, and a profile that declares no service shows no
  microphone: switching to one mid-recording discards what was captured.
  `transcription.language` is validated against the languages whisper knows,
  because the server answers an unknown code with a confident wrong
  transcription rather than an error.
- **Voice output in the Web chat**, behind a new optional
  per-profile `speech:` section naming a local text-to-speech server (written
  against Piper's HTTP server). With the default `autoplay: voice`, the answer
  to a message that was dictated is read aloud once the turn ends; typed
  messages get text only, and a 🔊 control on every answer reads it on demand.
  The host rewrites Markdown into speakable prose — code blocks and tables are
  announced rather than read, links keep their words — and cuts on a sentence
  boundary at `maxChars`. Audio is synthesised through the host and played with
  Web Audio, so the page's CSP is unchanged and nothing is written to disk.
  Recording, sending, Stop, switching chat or profile all silence the voice.
- **Contribution and reporting templates**: a bug-report form that asks
  for the surface, version and endpoint and warns that pasted transcripts
  become public, a pull-request template carrying the gate list and the MIT
  contribution acknowledgement, and issue contact links that route
  vulnerabilities to a private advisory instead of a public issue.
- **Trademark notice**: `THIRD_PARTY_NOTICES.md` states that the project is
  unaffiliated with the products it interoperates with.
- **Distribution licence notices**: every distributed surface includes the
  applicable third-party notices, and standalone packages ship the exact
  complete Node.js runtime licence.
- **Explicit AI-output identification** in Web, VS Code and the
  interactive CLI, including visible warnings, `AI` reply labels,
  machine-readable DOM role attributes and persisted `assistant_text` events.
- **Writable Web chat history**: selecting an older conversation now
  reopens its persisted transcript, reconstructs the model context and plan,
  and continues appending to that chat instead of locking the composer in a
  read-only file view.
- **Reliable mobile sidebar reopening**: after closing the sidebar on iPhone,
  a fixed, safe-area-aware menu button remains available outside the sliding
  layout.
- **Plain-text document attachments** in the Web composer through the
  picker, paste and drag-and-drop. Documents remain available with text-only
  models; unsupported containers are refused, and count, size, label and model
  context are bounded by the host.
- **Phone-safe Web layout** using dynamic viewport units, safe-area insets,
  keyboard resizing, touch-sized controls and visible history deletion on
  devices without hover.
- **One-command installation for the CLI and VS Code**: the Linux x64 release
  installer accepts `--all` or `--with-vscode` to install both in one pass.
  Source checkouts have the matching `npm run install:all`, which builds missing
  artifacts and verifies each installed package.
- **Image drag and drop** in the Web composer and the VS Code chat, in
  addition to the existing picker and paste paths. The same image count, type,
  size and active-model vision checks apply to every input route.
- **`localharness-web --host` and `--allowed-host`**: the browser UI can be served
  to another machine or through a reverse proxy. The bind address and the
  `Host` allowlist stay separate flags, so moving the listener never widens the
  anti-rebinding check on its own, and a non-loopback bind without an allowed
  host refuses to start instead of answering 421 to every request. A mutation's
  `Origin` may be `https://` for an allowed host, because a proxy terminates
  the TLS this process does not speak. The default is unchanged — loopback
  only.

## [0.1.0] — not yet released

The first release, prepared and frozen but not yet tagged: no `v0.1.0` tag
exists and no packages have been published. The date is set when the tag is
pushed. LocalHarness is an agentic coding assistant that cannot claim a
success it did not achieve: the model proposes, the host admits, the tool
executes, a verifier observes the postcondition, the transcript records.

It runs against a local `llama-server` or against any OpenAI-compatible
endpoint. Surfaces: desktop app, web UI, VS Code extension and CLI.

### Added
- **Concurrent VS Code chats**: opening or creating another chat no longer
  stops the active generation. Background sessions keep their own model,
  queue, transcript and approval state, with activity badges in chat history.
- **Visible model reasoning** in the CLI and web/desktop chat when the selected
  endpoint emits reasoning tokens, shown live in a distinct coloured panel.
- **Local web UI** with SSE streaming, image attachments, Stop, profile
  switching and redacted diagnostics. It never attaches the current directory;
  file and process tools use a private artifact workspace, while configured web
  search/fetch follows the active network policy. The server is bound to
  loopback and protects its APIs with HttpOnly cookies, `Host`/`Origin` checks, no CORS and a
  restrictive CSP.
- **Installable Windows desktop app**: a sandboxed Electron shell embeds the
  same web host and adds native workspace selection. The NSIS target produces
  `LocalHarness-Setup-0.1.0-x64.exe`, Start/Desktop shortcuts and uninstallation.
- **Normal-chat desktop startup** with no folder prompt and a collapsible
  sidebar. Normal mode exposes file creation, one-shot scripts and configured
  web tools inside a private artifact workspace; MCP and LSP remain tied to a
  selected project.
- **Chat history in the web and desktop sidebars**: earlier conversations are
  listed, reopened as writable conversations, and deleted from the same JSONL transcripts that
  are the audit log — no second index that could disagree with it. **＋ New**
  closes the current chat and starts an empty one, and is refused during a turn
  so a running generation cannot be abandoned unrecorded. Each surface lists
  only its own chats, and in workspace mode the list is that workspace's.
- **Release packaging for the VS Code extension and the CLI**, ready for when a
  release workflow exists (none is published yet): the build produces
  `localharness-vscode-<version>.vsix` and prebuilt CLI packages for Windows and
  Linux listed in one `SHA256SUMS`, and the installers verify it and update a
  per-user copy, so an end user would not depend on npm, Node.js or
  `node_modules`.
- **Interactive CLI controls**: `/status`, `/new`, `/history`, `/diff`, `/undo`
  and `/permissions`. Undo refuses to overwrite files changed after the last
  verified mutation.
- **CLI host separated from the entry point**: lifecycle, persistent chats and
  permission overrides have dedicated, testable modules.
- **Per-user CLI installation on Windows and Linux** with
  `npm run install:cli`: atomic copy of the standalone outside the checkout,
  registration on the `PATH` without administrative privileges, and startup with
  `localharness` from the directory chosen as the workspace.
- **RunEventV1**: every run emits an append-only JSONL stream that is the public
  record of what happened. The validator is fail-closed and rejects a run that
  closes with a tool still executing, an approval requested and never resolved,
  a mutation applied and never verified nor undone, or a `succeeded` outcome
  next to an exit code that says the opposite.
- **A single launch point for every tool process.** A static gate
  (`npm run check-process-seam`) fails the build if a module tries to launch a
  process on its own: environment, Windows behaviour and kill path are the same
  for every tool, and "under which isolation did this run execute" has a single
  answer.
- **The declared isolation is the real one, and it is not an operating-system
  one.** Every tool process runs `host-filtered`, with the permissions of the
  LocalHarness process: explicit policies, path confinement to the real workspace
  and output bounds stay, a kernel boundary does not. The descriptor that ends
  up in the manifest of every run cannot declare anything else, so a run cannot
  report a protection it does not have.
- **Transactional multi-file patches** with a recovery journal: recoverable
  after a kill, verified before success is declared, with Accept/Undo review.
- **Explicit policies** for writes, terminal, network, MCP and background
  processes. Web, MCP, background processes and extended LSP are opt-in: no
  configuration means no surface.
- **Profile switching rewrites and re-summarizes nothing**: the conversation
  continues on the new endpoint, replayed from the transcript.
- **Support Report** shared across surfaces, redacted before any copy or save.
- **Parity across surfaces**: hosts write their own RunEventV1 file and
  `npm run test:parity` compares what they actually emitted.
- **Host-owned exit codes**, generated in
  [packages/protocol/ERROR-CODES.md](packages/protocol/ERROR-CODES.md) and verified by
  `npm run check-error-codes`.
- **Append-only transcript** in `~/.localharness/transcripts/`, with turn states
  generated in [packages/core/TURN-STATE.md](packages/core/TURN-STATE.md).
- **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)** in the source and in the
  artifact, with licenses, provenance and checksums of the vendored binaries.

### Changed
- **Web and desktop no longer show a workspace card.** The desktop native
  **File** menu keeps project switching without occupying the chat sidebar.
- **Profile switches no longer render transcript status lines** in web or
  desktop; profile provenance remains persisted and the active model remains in
  the header.
- **Normal web and desktop chats can create artifacts, run scripts and search
  the web.** File/process access stays confined to app-owned storage, actions
  retain profile policy and approval cards, and generated files receive bounded
  authenticated download links. CLI already uses the same shared tool
  composition in its current workspace.
- **Neutral monochrome interface** across web and desktop: the green accent is
  gone and every translucent tint now derives from one `--accent-rgb` token
  rather than from colour values repeated through the stylesheet.

### Security
- Model output is untrusted input and never certifies its own effects.
- `ask` means user consent, not process isolation: commands run with the
  permissions of the LocalHarness process and can execute code from the selected
  workspace.
- Keys do not live in configuration files: `model.apiKeyEnv` names the
  environment variable to read.
- Transcripts under `~/.localharness/transcripts/` may contain sensitive project
  data.
- A `LOCALHARNESS.md` file is instruction text supplied by the project and cannot
  override host verification or policy.
- Assets, trust boundaries, declared residual risks and the reporting channel
  are in [SECURITY.md](SECURITY.md).

### Notes
- LocalHarness is a single codebase: TypeScript host, CLI, web, desktop and
  extension. There is no separate native engine to install, align or migrate.
- An unknown key inside a profile — for example a block left over from a
  previous configuration — is rejected fail-closed at startup instead of being
  silently ignored.
- The development history that preceded this first release is not distributed
  with the repository: this file starts here.
