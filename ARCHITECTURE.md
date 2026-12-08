# LocalHarness architecture

## Guiding rule

The model proposes; the host admits; the tool executes; a verifier observes the
postcondition; the transcript records. A model reply cannot declare a change
successful on the host's behalf.

## Flow of a turn

1. The host composes input, attachments and policy.
2. `core` calls the provider and interprets text or tool requests.
3. Policy decides before any mutating, terminal, MCP or network operation runs.
4. `tools-node` executes inside the workspace and verifies the resulting state.
5. `protocol` enforces a discriminated outcome: `succeeded` requires evidence.
6. The append-only transcript feeds rendering and replay.

Legacy Advisor events remain renderable for audit but are never rebuilt into
the model history.

## Hosts

- `apps/vscode-extension`: main chat, native reviews, VS Code LSP providers,
  profile switching that carries the conversation with it.
- `apps/cli`: terminal session; minimal entry point, application lifecycle and
  chat controller kept separate. Slash commands change host state only.
- `apps/web`: HTTP server bound to loopback by default — `--host` moves the
  listener and `--allowed-host` names what it answers, never one implying the
  other, and off loopback a token is required unless `--no-auth` says
  otherwise — SSE protocol and a responsive chat whose file and process tools are
  confined to an app-owned artifact workspace; reuses the shared composition,
  transcript and RunEventV1. Its session adapter also powers desktop project
  mode.
- `apps/desktop`: installable Electron shell; it introduces no second agent
  loop, but starts `apps/web` in-process inside a sandboxed `BrowserWindow` and
  exposes a minimal isolated bridge for native workspace selection.

The benchmark is external infrastructure and is not required to build or
package it.

## Packages

| Package | Responsibility | Main dependencies |
|---|---|---|
| `protocol` | message, tool, outcome and event types | none at runtime |
| `core` | orchestration, budget, replay | `protocol` |
| `provider-llamacpp` | OpenAI-compatible streaming client | `protocol` |
| `lsp-bridge` | transport-independent LSP contract | `protocol` |
| `syntax-tree` | bounded syntactic analysis | Tree-sitter |
| `tools-node` | filesystem, editing, execution and integrations | the boundaries above |
| `host` | shared host composition and diagnostics | core/provider/tools |
| `markdown` | answer Markdown: parser, code highlighter, DOM renderer | none |

A package exists when the boundary has an autonomous responsibility or more
than one consumer. MCP stdio, LSP stdio and web access each have a single
consumer, and are therefore internal modules of `tools-node` rather than
artificial packages. `markdown` is the other way round: two consumers, the
web page and the VS Code webview, which used to read answers differently.

## Inside core

`TurnOrchestrator` owns only the persistent session state: history, plan, tool
catalogue and the global generation numbering. For every input it creates a
`turn/turnExecution.ts`, which owns the loop and all the ephemeral state of the
turn (budget, recovery, warnings, cost and progress).
`turn/providerExchange.ts` instead delimits a single generation: it prepares
the request, adopts the response into the history and records metrics and
guardrails. `turn/toolBatchCoordinator.ts` runs the calls of one generation in
order and reduces the batch to a typed decision: new generation, recovery or
stop. It can neither close the turn nor write continuations into the history.
The `turn/toolCallPipeline.ts` pipeline owns the entire boundary of a tool
call: parsing, budget, policy, execution, verification, review and the closing
of calls that were never executed. The statechart in `turn/stateMachine.ts`
governs the coarse transitions of the turn.
`turn/warningGate.ts` owns the ledger, the recheck and human acceptance;
`turn/progress.ts` keeps only counters derived from outcomes and cannot spend
recovery or produce events. Cost, context accounting and recovery remain
separate modules under `turn/`.

The pipeline is not public API: it is built by the orchestrator with the
session's transcript, history, budget and catalogue. That direction stops a
host from skipping admission or verification by hand-composing only part of
the cycle.

## Contributor map

| If you need to change | Entry point | Boundary not to bypass | Minimum gate |
|---|---|---|---|
| turn decisions | `packages/core/src/turn/turnExecution.ts` | `TurnPhaseMachine` and transcript | `core` tests |
| a single generation | `packages/core/src/turn/providerExchange.ts` | provider-safe history and accounting | `providerExchange.test.ts` |
| batch order and recovery | `packages/core/src/turn/toolBatchCoordinator.ts` | the `next_generation/recover/stop` result | `toolBatchCoordinator.test.ts` |
| tool policy/execution | `packages/core/src/turn/toolCallPipeline.ts` | Intent → Policy → Execute → Verify | `toolCallPipeline.test.ts` |
| a Node tool implementation | the domain folder under `packages/tools-node/src/` | confinement, typed outcome and `verify()` | the domain's tests |
| browser tools | `packages/tools-node/src/browser/` (`tools.ts`, `session.ts`) | origins enforced by the host, secrets by name only, uploads confined; `snapshot.ts` and `actions.ts` see only the CDP send/listen seam | `browser*.test.ts` (scripted CDP browser) + `npm run smoke:browser` on a machine with Chrome or Edge |
| VS Code session | `apps/vscode-extension/src/chat/session.ts` | host events and recovery barrier; a chat gets its file with its first event, not when the view opens | `firstChatTurn.test.ts` + extension tests |
| VS Code remote mode | `apps/vscode-extension/src/remote/remoteChat.ts` | one configured origin, no redirects; the web host keeps the policy | `remote*.test.ts` |
| webview messages and controls | `apps/vscode-extension/src/webview/main.ts` | no success inferred from the UI; the starting page is a view, never a chat, and no host message may leave it over its own output | `check-webview.cjs` |
| webview review/approval | `apps/vscode-extension/src/webview/decisionCards.ts` | decision correlated to the host call | `check-webview.cjs` |
| VS Code plan dropdown | `apps/vscode-extension/src/webview/planPanel.ts` | the plan is drawn outside the log; only a plan filed during a turn may open itself | `check-webview.cjs` |
| CLI executable bootstrap | `apps/cli/src/main.ts` | delegates to `startCli` only | CLI build |
| CLI interactive lifecycle | `apps/cli/src/app.ts` | typed commands, queued input and flush | CLI tests |
| CLI chat and permissions | `apps/cli/src/chat/chatController.ts`, `sessionPermissions.ts` | writer/transcript inseparable; override not persistent | CLI tests |
| chat hand-over to a memory service | `packages/tools-node/src/consolidate/consolidator.ts` | the mirror tee (only what the recorder wrote); a delivery counts only on a matching acknowledgement; no deletion | `consolidate.test.ts` + `storageConfig.test.ts` |
| CLI undo | `packages/tools-node/src/git/autoCommit.ts` | after-state comparison and compare-and-swap update-ref | `gitAutoCommit.test.ts` |
| Web session and API | `apps/web/src/host/session.ts`, `server.ts` | loopback by default, explicit Host allowlist, Host/Origin/cookie, optional shared token (`host/authToken.ts`); transcript is authoritative | Web tests + `test:contract` |
| browser rendering | `apps/web/src/page/` (wired by `main.ts`) | safe DOM; no inferred success | `apps/web/tests/page/` |
| desktop shell and installer | `apps/desktop/src/main.ts`, `package.json` | sandboxed `BrowserWindow`; shared Web host | desktop tests + NSIS package |

File size is a signal, not an automatic violation. An extraction is acceptable
when it introduces a nameable contract, a clear lifetime or a direct gate.
Moving private helpers around without reducing the reasons to change creates
navigation, not modularity.

## Inside the apps

Each app is a small program of its own: its entry points stay at the top of
`src/`, so the paths its bundles and binaries are built from never move, and
everything else sits in the folder of the concern it serves. The web, CLI and
desktop READMEs carry their own maps; the extension's is here, because its
README is its Marketplace page.

`apps/vscode-extension`:

| Folder | Runs in | Holds |
|---|---|---|
| `src/` | extension host | `extension.ts` (activation), crash recovery run at activation, the diagnostics command |
| `src/view/` | extension host | the sidebar view: its provider, chat navigation and the webview document |
| `src/chat/` | extension host | the session: approvals, reviews, live chats, health, SSH tools, image capabilities |
| `src/lsp/` | extension host | the bridge from VS Code's language providers to the LSP contract |
| `src/remote/` | extension host | remote mode: the URL rule, the HTTP+SSE client of a `localharness-web` host and the adapter to webview messages |
| `src/webview/` | webview | the chat UI, bundled to `dist/webview.js` and checked by `scripts/check-webview.cjs` |
| `src/test/` | tests | the `vscode` module stub used by the unit, contract and parity suites |

## Remote mode of the VS Code extension

With `localharness.remote.url` set, the extension starts no session of its
own: it becomes one more client of a `localharness-web` host already running
on another machine, beside the browser tabs on that host and on a phone. One
conversation, many screens; the agent, its tools, its files and its terminal
are the remote machine's.

The choice is a *remote surface* on the Node side of the extension, not the
web page in a webview. The page refuses to be framed (`frame-ancestors 'none'`,
`X-Frame-Options: DENY`), and that refusal is what keeps a tool approval from
being clickjacked, so it stays. Instead:

- `remote/remoteUrl.ts` accepts exactly one origin, `http:` or `https:`, with
  no credentials, path or query. Every request the client makes goes to that
  origin and redirects are refused, so a configured host can never send the
  extension anywhere else.
- `remote/remoteClient.ts` speaks the web host's own protocol, as a browser
  would: `GET /` for the session cookie, `GET /api/events` for the SSE stream
  that opens with a bootstrap snapshot, and JSON `POST`s with
  `Origin: <configured origin>`. The cookie lives only in memory and never
  reaches a log. A dropped or silent stream (no byte for 45 s, while the host
  pings every 20 s) reconnects with backoff and re-reads the snapshot; a 401
  (host restarted, new cookie) fetches the page again. A host started with
  `--auth-token-file` also gets `Authorization: Bearer <token>` on every
  request; the token comes from the system keychain, one entry per origin.
- `remote/remoteAdapter.ts` translates snapshots and events into the messages
  the existing webview already draws. Most of them are the same messages:
  `event`, `delta`, `turn_started`, `turn_done`, `session_cost` and the
  progress messages cross unchanged. A bootstrap becomes a chat reset plus a
  replay of its transcript events; a session state becomes the status,
  profile, permission, SSH and recording messages; a decision becomes the
  approval card the local session would have shown.
- `remote/remoteChat.ts` maps the webview's requests onto the routes: a
  message, Stop, approvals, permission and SSH modes, profile switch, chat
  list, new, resume and delete; `remote/remoteChanges.ts` adds the host's
  changes (see below).

What only makes sense on the laptop is switched off in remote mode with a
message, not left broken: the file pickers and `@` mentions of the laptop's
workspace, the Claude Code consultant of this editor window, the local
transcript and RunEventV1 files. The web host runs one turn at a time and
answers a second message with 409; the extension queues messages typed while
a turn is running (as in local mode) and, if another device wins the race,
puts the message back in the composer and says why.

### The host's changes in the editor (diff and Undo)

Locally the editor reviews a verified mutation before the turn goes on: the
orchestrator's `beforeExecute` hook captures the complete before-state of the
path, `reviewOutcome` pauses with the before/after pair, and Accept or Undo
decides (`chat/review.ts`). On a web host there is nobody to wait for, and the
files are on another machine. What the remote client still needs is the same
evidence afterwards: what each change did, its diff, and a way back.

**What the host kept before this.** Only in workspace mode, and only in a Git
repository, did the web host keep a before-state: the commit of each verified
mutation on `localharness/auto` (the CLI's `/undo`). `localharness-web` serves
its private artifact area (chat mode), which is neither, and the transcript
holds the arguments of a write, not the content it replaced. So the host did
not keep the "before" of the files a remote client would ask about.

**The choice: a change journal in the host's memory**
(`packages/host/src/changeJournal.ts`). The web session gives the orchestrator
the same two hooks the editor uses, with the editor's own snapshot functions
from `tools-node` (`capturePatchReviewSnapshots`, `finalizePatchReviewSnapshots`,
`undoPatchReviewSnapshots`; `rename_symbol` reports its baselines through the
raw evidence, as for the editor). `beforeExecute` captures the before-state of
the path `edit_file`, `write_file` or `delete_file` names; `reviewOutcome`
records the verified after-state and returns the outcome unchanged. It never
pauses and never fails a call: a snapshot that cannot be taken costs that
change its diff and Undo, not the change. It works in both modes and without
Git. Bounds: 8 MiB per change (a larger file is sized with `stat` and never
read), 64 MiB held in all (oldest contents dropped first), 500 changes; 2 MiB
per file served. A file that is not UTF-8 text (binary, another encoding) is
listed without diff or Undo: the snapshots are decoded text, and a restore of
it would write other bytes while its verification still passed. Deleting a
chat drops its changes from memory too. Kept in memory on purpose: it is
lost when the host stops (the list says since when it holds changes), and file
contents never reach the disk through it, so a profile that encrypts its chats
at rest does not get a plaintext copy of the files they touched.

**Routes** (`apps/web/src/host/server.ts`), authenticated like every `/api/`
route (session cookie or `--auth-token-file` Bearer token, `Host` checked
against `--allowed-host`):

| Route | Answer |
|---|---|
| `GET /api/changes` | `{ available, since, changes[], undo: { allowed, reason? } }` for the current chat. Each change: `id`, the `callId` of the tool call, `tool`, `at`, `files[]` (`path`, `added`/`modified`/`deleted`, bytes before and after), `diff`, `undo`: `next` / `earlier` / `none` with `reason`. |
| `GET /api/changes/file?id=&path=&side=before\|after` | `{ exists, content, bytes }` from the journal's memory, never from the disk, and only for a path that change recorded. 400 for a malformed id, an absolute path or a `..` segment (before the session sees it), 404 otherwise, 413 above 2 MiB. |
| `POST /api/changes/undo` `{ id }` or `{ all: true }` | Behind the `Origin` and JSON gates of every mutation. 409 with a `code` when the session refuses: `busy` (a turn is running), `writes_denied`, `stale` (`id` is not the next change), `nothing_to_undo`, `policy_denied`. Otherwise 200 with one result per attempted restore: `restored`, `conflict` or `failed`, with its detail. |
| SSE `{ type: "changes_updated" }` | After a change is recorded and after an Undo; every client re-reads the list. |

**Undo follows the rules of `/undo`.** Conditional: a path that no longer
matches the recorded after-state (the user, another chat or a command changed
it) is a conflict, never an overwrite; the restore is verified, and a failed
write rolls the after-state back. Newest first: only the newest reversible
change of the chat can be named, and `all` walks back from there, stopping at
the first that does not restore. Every path is resolved inside the workspace
again before it is written, and a path that is now a symbolic link (dangling
or not) is a conflict: a restore never writes through a link. A file the
change deleted comes back with its permission bits. Refused during a turn, like every other action
that changes the session, and held like a turn while it writes. Each attempt
is a `workspace_undo` transcript event — the one `/undo` writes — so every
device shows it and the model hears of a restore on its next turn.

**Permissions.** An Undo writes files, so `fileWritesPolicy: deny` refuses it,
whether the deny comes from the profile (which no session mode lifts) or from
the session's `deny` mode; the workspace policy judges each restore as the
`write_file` or `delete_file` it is. The refusal says whether the profile or
the session's deny mode refused. The CLI's `/undo` used to restore under a
deny; it now refuses too (`undoRefusedByPolicy`, shared). With `ask`, the
editor's confirmation dialog is the question; a client that calls the route
directly with the token is not asked by the host.

**In the editor** (`remote/remoteChanges.ts`), mapped onto the local review:

| Local review | Remote |
|---|---|
| review card on the tool chip | the same card on the same chip (by `callId`), titled "Applied on <host>" |
| View diff: two untitled documents in `vscode.diff` | two read-only documents of the `localharness-remote:` scheme (`TextDocumentContentProvider`), fetched from `GET /api/changes/file`, in `vscode.diff` |
| Accept | no button: the change is already written; the card says so |
| Undo / Undo all (a transaction) | Undo on the newest change, Undo all (N) when more are reversible, after a modal confirmation; `earlier` and `none` cards say why they have no button |

A host without the routes answers 405 to the list (its "not a POST" branch;
404 is read the same way): no cards are drawn, the editor says once that the
host predates them, and it asks again only on the next bootstrap. Changes made by `run_command` are not
journaled: a shell command declares no paths to snapshot before it runs.

## Inside the VS Code webview

`webview/main.ts` connects the browser message protocol to the renderers and
the shell controls. DOM elements and scrolling live in `dom.ts`, attachments in
`attachments.ts`, metrics in `metrics.ts`, and the human decisions correlated
to tool calls in `decisionCards.ts`. Answers are drawn by `@localharness/markdown`,
the renderer the web page uses, with its copy button routed through the host. A card can only
send a choice; the host keeps the policy, the hash and the final decision.

## Inside tools-node

| Folder | Responsibility |
|---|---|
| `analysis/` | maps, dependencies, syntax, impact and conceptual search |
| `browser/` | CDP over a pipe, browser discovery, origin guard, session lifecycle, page snapshot, actions, secrets, journal, report and the browser tool adapters |
| `chat/` | mentions, transcript, retention and chat archive |
| `consolidate/` | `storage.consolidate`: the end-of-session delivery of a chat to a memory service, the acknowledgement check, the queue and the register |
| `config/` | global config, project instructions and workspace policy |
| `editing/` | patches, review, journal and transactional recovery |
| `execution/` | commands, tests and background processes |
| `filesystem/` | reading, search, listing and scan confinement |
| `git/` | read-only status, diff, log and blame |
| `lsp/` | tool adapters and internal stdio transport |
| `mcp/` | stdio client and internal tool adapters |
| `web/` | SSRF guard, bounded HTTP, page-to-Markdown extraction, built-in search engines and tool adapters |

`src/index.ts` is the only public API. Fixtures and scripted servers stay in
`tests/fixtures` and are not exported from the runtime.

## SOLID applied pragmatically

- responsibilities separated by domain, not one file per class;
- dependencies pointing at contracts (`protocol`, `lsp-bridge`);
- composition in the hosts, shared behaviour in `host`;
- opt-in extensions absent from the surface unless configured;
- no abstractions without a second observable use case.

## Security boundaries

Real paths confined to the workspace, MCP and terminal under policy, web
tools admitted without asking and their traffic protected against DNS
rebinding/SSRF,
bounded output and patches published with a recoverable journal. Details and
assumptions are in the [threat model](SECURITY.md#threat-model).
