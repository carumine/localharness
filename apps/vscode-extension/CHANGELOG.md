# Changelog

This chronology describes the content of the extension and does not replace the
packaging gates.

## 0.1.0 — not yet released

First release. The extension is one of the two primary surfaces; the
other is the CLI, and they share host, policies and run contract.

- **Agentic chat with a verified loop.** Every turn writes its own public
  contract to `~/.localharness/runs/<runId>.jsonl`, in the same RunEventV1 format
  as the CLI: the two files are comparable, and `npm run test:parity` compares
  what the two surfaces actually emitted.
- **Tool processes run host-filtered**, with the permissions of the LocalHarness
  process: explicit policies, path confinement to the real workspace and output
  bounds stay, a kernel boundary does not. The real level is recorded in every
  run, so the extension cannot declare a protection it does not have. Nothing
  privileged runs at startup.
- **Transactional multi-file patches** with a recovery journal, postcondition
  verification and Accept/Undo review.
- **Visible verification evidence** on every tool card: admission reason,
  checked postcondition, transaction semantics, retained Accept/Undo state and
  a link to the latest validatable RunEventV1 transcript.
- **Profile switching does not create a linked chat**: it changes the endpoint
  and continues the same conversation, replayed from the same transcript.
- **Chats can run concurrently**: New/Open changes only the visible chat, while
  previous model turns, queues and approvals stay live in the background and
  expose their state in chat history.
- **Remote host mode.** `localharness.remote.url` turns the chat into one more
  screen of a `localharness-web` on another machine (for example over
  Tailscale): same conversation as its browser and a phone, the host's model,
  files and terminal, laptop-only features switched off with a message. It
  counts as watching the chat only while the window has the focus and the
  chat view is visible, so the host's phone notifications go out otherwise.
  `remote.authTokenFile` can supply the token from a private file for the same
  origin, reread on every connection; the manually stored key still wins.
- **Show Support Report** shared with the CLI, redacted before any copy or
  save.
- **Chat commands with their help**: `/help` lists them, `/help <command>`
  explains one (forms, effects on the session and the permissions, where it
  works), and `/` in an empty box opens a menu.
- **MCP, background processes and extended LSP are opt-in**: no
  configuration means no surface. Web search and fetch run unless
  `tools.webPolicy` says otherwise.
- The extension activates only in trusted workspaces and does not support
  virtual workspaces: the reasons are declared in `package.json` under
  `capabilities`.

The development versions that preceded this first release are not distributed
with the repository: the detailed history is not available here, and this file
starts from this entry.
