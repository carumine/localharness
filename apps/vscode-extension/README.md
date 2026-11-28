# LocalHarness for VS Code

**An agentic coding assistant that cannot claim a success it did not achieve.**

LocalHarness connects VS Code to a local `llama-server` or another
OpenAI-compatible endpoint. The model proposes an action; the extension owns
admission, execution, mechanical verification and the audit trail. There is no
telemetry. Assistant messages are visibly and machine-readably identified as
AI-generated and may be wrong.

## 60-second quick start

1. Start an OpenAI-compatible server. A local server normally needs no key:

   ```powershell
   llama-server -m <model.gguf> --jinja -c 32768 -ngl 99 --port 8080
   ```

2. Create `%USERPROFILE%\.localharness\config.yaml` on Windows or
   `~/.localharness/config.yaml` on Linux:

   ```yaml
   defaultProfile: local
   profiles:
     local:
       model:
         apiBase: http://127.0.0.1:8080/v1
         model: local-model
         maxOutputTokens: 8192
       tools:
         fileWritesPolicy: ask
         terminalPolicy: ask
   ```

3. Open a trusted folder in VS Code, select the LocalHarness icon in the Activity
   Bar and ask it to inspect or change the project. With `fileWritesPolicy:
   ask`, verified edits pause for **Accept** or **Undo**.

For a remote endpoint, put only an environment-variable name in YAML:

```yaml
model:
  apiBase: https://api.example.com/v1
  model: your-model
  apiKeyEnv: OPENAI_API_KEY
```

Restart VS Code after setting the variable. Do not put the key itself in the
configuration file.

## Verification you can see

Every tool card exposes the host-owned facts used to reach its result:

- **Admission** — allowed, denied or awaiting approval, with the policy reason.
- **Postcondition** — what the host checked against the real workspace.
- **Transaction** — whether the edit is an all-or-nothing workspace
  transaction.
- **Accept / Undo** — pending, accepted, automatically admitted or restored.
- **Transcript** — opens the latest RunEventV1 JSONL record for independent
  validation.

Validate a run record with the companion CLI:

```powershell
localharness transcript validate --input <run.jsonl> --require-finished
```

The validator rejects incomplete approvals, tools left running, mutations that
were neither verified nor rolled back, and inconsistent successful outcomes.

## Why LocalHarness is different

Most coding assistants report what the model says happened. LocalHarness makes the
host prove what happened:

- **Verified tool loop.** A tool outcome becomes `succeeded` only after its
  declared postcondition is checked.
- **Transactional edits.** Multi-file patches use captured before/after state,
  a crash-recovery journal and all-or-nothing Accept/Undo. Symbol renames verify
  every target hash and roll back partial writes.
- **Host-owned policy.** Model output cannot grant itself filesystem, terminal,
  network or MCP permission.
- **Public run contract.** Every turn writes an append-only RunEventV1 stream;
  CLI, web and VS Code parity tests compare the records the hosts actually emit.
- **Local-first, remote-compatible.** Use a local model with no credential, or
  reference a cloud key through an environment variable.

## Daily use

- `＋` starts a separate chat without stopping work in the previous one.
- The chat list marks running, updated and approval-required sessions.
- Switch profiles without abandoning the current conversation.
- Attach an image with the picker, paste or drag and drop when the active model
  advertises vision support.
- Select workspace files with the document button or type `@path` in the
  composer.
- The **permission** selector has the four modes of every host: **Profile**
  (what the profile says), **Ask** (before file writes and commands),
  **Allow** (approve for me in this chat) and **Deny** (no file writes,
  terminal, MCP or delegation). Ask and Allow leave MCP and delegation as the
  profile says. A new chat starts on Allow when the profile allows file
  writes and the terminal, on Ask otherwise, so edits keep their review. A deny written in the profile
  holds under every mode; a profile switch never carries **Allow** onto a
  profile that asks.
- The **SSH** selector admits `ssh`, `scp` and `sftp` for the current chat
  only. It is locked while a turn runs, and `SSH: profile` hands the decision
  back to `tools.sshPolicy` in the configuration.
- Run **LocalHarness: Open Current Transcript** or select **Transcript** in the
  view to inspect the audit record.
- Run **LocalHarness: Show Support Report** to preview a redacted report before
  copying or saving it.
- Type `/help` in the chat for its commands (`/status`, `/memory`, `/new`,
  `/profile`, `/compact`, `/record`, `/diff`), or `/` in an empty box for the
  menu; `/help <command>` explains one: arguments, effects, where it works.

## Commands and settings

| Command palette | What it does |
|---|---|
| **LocalHarness: Open Chat** | Show the chat view (the same as **LocalHarness: Focus on Chat View**) |
| **LocalHarness: Show Support Report** | Print a redacted report of this session in the output channel, then offer to copy or save it; nothing is sent anywhere |
| **LocalHarness: Open Current Transcript** | Open the chat's JSONL record in the editor (local mode) |
| **LocalHarness: Connect to Remote Host** | Ask for a `localharness-web` URL, store it in `localharness.remote.url` and reload the chat in remote mode |
| **LocalHarness: Disconnect from Remote Host** | Empty `localharness.remote.url`: the chat runs locally again, unless `remote.url` in `config.yaml` names a host, which the command then points to |
| **LocalHarness: Set Remote Host Token** | Store the remote host's `--auth-token-file` token in the system keychain, for that host only; empty removes it |
| **LocalHarness: Mirror This Chat to Another Device** | The same switch as **Mirror this chat…** in the chat's **+** menu: ask for the hub, say what leaves, then start or stop the copy |
| **LocalHarness: Open Configuration File** | Open `~/.localharness/config.yaml` (or `LOCALHARNESS_CONFIG`); when it does not exist, offer to create it with one profile for `http://127.0.0.1:8080/v1`, then reload the chat |

These settings are **overrides**: the place to write the remote host and the
mirror once, for the editor and the CLI together, is the root of
`~/.localharness/config.yaml` (`remote: { url }`, `mirror: { url, tokenFile,
host, redact }`). A setting left empty leaves the file in charge; precedence:
setting > `LOCALHARNESS_MIRROR_*` variable > `config.yaml`. `/status` shows
where the running mirror came from.

| Setting | Default | What it does |
|---|---|---|
| `localharness.remote.url` | empty (local mode) | URL of the `localharness-web` host the chat runs on. `http://` or `https://`, host and optional port only; user settings only |
| `localharness.mirror.url` | empty (no copy) | URL of a `localharness-web` host that receives a copy of the chats this machine runs, so another device can watch them and leave text back as a draft. The opposite of `localharness.remote.url`: with a mirror the chat stays here. User settings only, so a workspace cannot redirect your transcripts |
| `localharness.mirror.tokenFile` | empty (no copy) | Path of the file holding the hub's mirror token (the same secret its `--mirror-token-file` names, mode `600`). A path, never the secret: settings sync would carry a token away |
| `localharness.mirror.host` | the host name | The label the hub shows for this machine in its list of mirrored chats |
| `localharness.mirror.redact` | `false` | Mask credential-looking text in the copy before it leaves; the local transcript keeps what happened. **Mirror this chat…** asks again at the moment of switching on, and its answer wins |

Profiles, permissions, memory and the rest live in `~/.localharness/config.yaml`,
shared with the CLI and the web host: see the
[configuration reference](https://github.com/carumine/localharness#configuration-reference).

## Watch from another device

Open the chat's **+** menu and choose **Mirror this chat…**. The chat keeps
running here; a copy of it goes to a `localharness-web` hub, which shows it in
its own chat list so a phone or a second machine can follow along.

The switch asks for the hub's URL and the path of the file holding its token —
never the token itself, which would be recorded if it were typed into the chat —
unless the `mirror:` section of `config.yaml` (or `localharness.mirror.url` and
`localharness.mirror.tokenFile` over it) already names them. Then it says what leaves before anything does: every message and every tool
result of each chat of this session, **from its first event**, including the
content of files those results read, plus the machine name, the workspace path
and the profile name. What does not leave is the point: the model, the tools, the
files and the approvals stay here, and nothing that device sends runs anything on
this machine. You then choose masked or as-recorded for credentials, and can
change your mind on every switch.

What may come back is text, and it is a second switch. The viewer gets a box under
the copy; what they type waits in a mailbox on this machine and lands in your
message box as a **draft** — never sent, never run, never an approval. **+** →
**Text from the viewer** closes that mailbox, and while it is closed the hub
refuses the text instead of queueing it, so the box on the phone disappears too.
It is a separate item because watching a chat and being answered by it are two
different things to agree to; the CLI has the same switch as `/mirror input on|off`
and the same list of what is waiting as `/mirror inbox`.

While the copy is going a `→ host:port` pill sits in the top bar (hover it for the
full statement), the menu item reads "Mirroring — click to stop", and the pill
counts what nobody has picked up yet (`→ pi.local:8080 · 2 waiting`). Both switches
work in the middle of a turn: switching changes nothing about what is running, and
switching on carries the chat from its first event, so nothing said before the
switch is missing on the phone. Stopping does not take the copy back — the hub
keeps it with its own storage settings until its retention removes it, while
deleting a chat here also asks the hub to drop its copy. Text that arrived and was
never shown is handed to the composer one last time rather than lost with the link.

The hub must run with `--mirror-token-file` holding the same token. Keep it on a
private network such as Tailscale: over plain `http` the copy travels
unencrypted. See
[Watching a chat that runs elsewhere](https://github.com/carumine/localharness#watching-a-chat-that-runs-elsewhere).

## Remote host

Run **LocalHarness: Connect to Remote Host** and enter the URL of a
`localharness-web` running on another machine, for example
`https://workstation.example-tailnet.ts.net` published with `tailscale serve`,
or `http://100.x.y.z:4317` over Tailscale (or write it once as `remote.url` in
`~/.localharness/config.yaml`, or set `localharness.remote.url` in your user
settings, which wins). The chat then becomes one more screen of that host's
conversation, next to its browser tabs and a phone: what is written on one
appears on all. The model, files and terminal are the remote machine's, and
the chat says so under the top bar. **LocalHarness: Disconnect from Remote
Host** returns to the local session.

The agent's file changes are already written on the host, so there is no
Accept: each tool call that changed files shows "Applied on <host>", with
**View diff** (VS Code's diff editor, read-only copies of before and after) and
**Undo** for the newest change, which the host performs only if the files still
match what the agent wrote. The laptop's file pickers, the editor's Claude Code
consultant and the local transcript files are switched off with a message. The host runs one turn at a time: a message typed during a
turn is queued, and one that cannot be sent goes back to the message box. A
host started with `--auth-token-file` wants its token: run **LocalHarness: Set
Remote Host Token** (kept in the system keychain for that host, never in
settings). The chat tells the host whether you are looking at it: only while
the VS Code window has the focus and the chat view is visible. Otherwise the
host counts this editor as away, and its phone notifications go out. Expose the host only on a private network such as Tailscale, with
`--allowed-host` and the token, never on a public address. See [Remote host](https://github.com/carumine/localharness#remote-host).

## Security boundary

LocalHarness activates only in trusted, local filesystem workspaces. Tool
processes run with the permissions of the VS Code process; policy, path
confinement, bounded output and verification are enforced, but this is not an
operating-system sandbox. Read the full [security policy](https://github.com/carumine/localharness/blob/main/SECURITY.md)
before using tools on an untrusted repository.

Web search and URL fetching are always available and run without asking
unless the profile's `tools.webPolicy` says otherwise; MCP servers run only
when configured, under `tools.mcpPolicy`. LocalHarness does not provide inline autocomplete,
a DAP debugger, or Eclipse/IntelliJ integrations.

SSH, SCP and SFTP are rejected before a process is spawned unless the profile
sets `tools.sshPolicy: allow` or the chat's **SSH** selector admits them. The
selector is chat-scoped: it never writes to the configuration, it cannot change
a turn already in flight, and the composer line states `ssh allowed` for as long
as the relaxation is active. This is command admission, not an operating-system
network boundary.

Chat and RunEventV1 records are stored locally and each history directory has
a default 256 MiB cap, preserving its newest three files. Remote model
endpoints can receive the conversation and relevant workspace content. Review
[Data and privacy](https://github.com/carumine/localharness#data-and-privacy)
before use.

## Links

- [Documentation and configuration](https://github.com/carumine/localharness#readme)
- [Issues](https://github.com/carumine/localharness/issues)
- [Changelog](https://github.com/carumine/localharness/blob/main/apps/vscode-extension/CHANGELOG.md)
- [MIT license](https://github.com/carumine/localharness/blob/main/LICENSE)
