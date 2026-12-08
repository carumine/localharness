# LocalHarness

**A coding agent for local models, built so that a run cannot record a success the host did not verify.**

LocalHarness runs an agent loop against a local `llama-server` (llama.cpp or ik_llama) or any
OpenAI-compatible endpoint, from a CLI, a VS Code extension, a local web UI and a Windows desktop
app. The model only proposes. The host decides by policy whether a tool call runs, executes it,
checks the resulting state of the workspace, and writes every step to an append-only record that
a validator can reject.

- **Verified outcomes.** A change counts as done when the host has checked its postcondition,
  never because the model said so. Multi-file patches are transactional and recoverable after a kill.
- **An auditable record.** Every run is a JSONL file (RunEventV1) you can validate and replay:
  `localharness transcript validate --input run.jsonl`. All surfaces emit the same contract, and
  tests compare what they actually wrote.
- **Policies in one file.** File writes, terminal, web, MCP, SSH and delegation are `ask`, `allow`
  or `deny` per profile in `~/.localharness/config.yaml`. A profile for confidential code can keep
  everything on the machine.
- **Made for local models.** Guards against loops, repeated failed calls and context overflow;
  compaction and context handoff; one conversation that survives a profile switch.
- **Nothing phones home.** No account, no telemetry, no crash reporting.

**What it is not.** Not a sandbox: tools run with your user's permissions, and `ask` means consent,
not isolation — read [SECURITY.md](SECURITY.md) before pointing it at code you do not trust. Not a
product: this is a personal project, developed with AI coding agents under my direction, with no
support guaranteed; issues and pull requests are welcome but may sit unanswered. The installers
cover Linux x64 and Windows x64; macOS is untested. There is no binary release yet, so you install
from source. Every surface labels assistant replies as AI-generated: outputs can be wrong and stay
untrusted until reviewed.

[Quick start](#quick-start) · [Platforms](#platforms) · [Features](FEATURES.md) ·
[Security model](SECURITY.md) · [Architecture](ARCHITECTURE.md) ·
[Configuration reference](#configuration-reference)

---

## Quick start

About ten minutes on Linux or Windows, from source.

**You need**

- Git and npm.
- **Node.js 24.13.0 or 24.19.0** to install. The standalone CLI embeds the Node that builds it and
  ships that exact version's licence from `legal/`; with any other version
  `npm run install:all` builds everything and then stops at `build:standalone`. Building and
  testing (`npm run build`, `npm test`) work on Node 22.12+ and 24, as in the CI.
- A llama.cpp or ik_llama `llama-server` and a model that supports tool calling.
- VS Code, only if you want the extension.

**1. Start the model server**

```bash
llama-server -m <model.gguf> --jinja -c 32768 -ngl 99 --port 8080
```

`--jinja` enables the chat template that tool calls and reasoning need; without it tool calls do
not start. The command is the same in PowerShell (`llama-server.exe` on Windows).

**2. Build and install**

```bash
# Linux (bash)
git clone https://github.com/carumine/localharness && cd localharness
npm ci
npm run install:all -- --only cli          # or: --only cli,vscode
```

```powershell
# Windows (PowerShell)
git clone https://github.com/carumine/localharness; Set-Location localharness
npm ci
npm run install:all -- --only cli          # or: --only cli,vscode
```

This builds a standalone `localharness` executable, installs it for the current user
(`~/.local/share/localharness` with a link in `~/.local/bin` on Linux,
`%LOCALAPPDATA%\Programs\LocalHarness` on Windows), adds it to `PATH` and checks that it runs.
Open a new terminal afterwards. Without `--only`, every supported surface is installed: on Windows
that includes the Desktop app, and both platforms need the VS Code CLI (`code`) on `PATH`.
`npm run install:all -- --help` lists the options.

On another Node version, skip the install and run the CLI from the checkout:
`npm run build`, then `node apps/cli/dist/main.js` (in PowerShell too).

**3. Chat in a project**

```bash
cd <your-project>
localharness
```

With no configuration file LocalHarness starts on its built-in defaults and says so: the endpoint
`http://127.0.0.1:8080/v1`, a prompt before every file write and terminal command, SSH blocked, and
web search and fetch allowed **without a prompt** (set `tools.webPolicy: ask` for code you do not
trust). `/help` lists the chat commands; `/permissions` shows what the session may do; `/exit`
leaves.

**4. Write a configuration when you need one**

`~/.localharness/config.yaml` on Linux, `%USERPROFILE%\.localharness\config.yaml` on Windows:

```yaml
defaultProfile: local
profiles:
  local:
    model:
      apiBase: http://127.0.0.1:8080/v1
      model: local-model
    tools:
      fileWritesPolicy: ask      # ask | allow | deny
      terminalPolicy: ask
      webPolicy: allow           # web_search and web_fetch
```

Unknown keys are refused at startup. Everything else — remote endpoints and API keys, voice,
images, memory, consultants, browser tests — is optional: see
[Configuration in depth](#configuration-in-depth) and the
[configuration reference](#configuration-reference).

**5. VS Code**

After `--only cli,vscode`, restart VS Code, open a trusted folder and select the LocalHarness icon
in the Activity Bar. Edits pause for **Accept** or **Undo**.

**6. Check a run**

```bash
echo "Read README.md and summarise it in three lines." > prompt.txt
localharness run --input prompt.txt --format jsonl --transcript run.jsonl
localharness transcript validate --input run.jsonl
```

```powershell
"Read README.md and summarise it in three lines." | Out-File prompt.txt -Encoding utf8
localharness run --input prompt.txt --format jsonl --transcript run.jsonl
localharness transcript validate --input run.jsonl
```

`run` is non-interactive: anything that would ask is refused, and the exit code says how it ended
(`0` succeeded, `10` denied by policy, `13` provider or context failure, `14` tool or turn failure;
the full list is under [Using LocalHarness](#using-localharness)).

> **The web UI and `localharness-web`.** No installer puts `localharness-web` on `PATH` yet.
> From the checkout, `npm run web -- --profile local` builds and starts it. Wherever this document
> writes `localharness-web <options>`, run `node <checkout>/apps/web/dist/main.js <options>` after
> `npm run build`. The page is a chat with a private file area, not a project workspace: for work
> on a repository use the CLI or VS Code.

### Platforms

| | Linux x64 | Windows x64 | macOS, arm64 |
|---|---|---|---|
| CLI (`install:all`) | yes | yes | no installer, untested |
| VS Code extension | yes | yes | untested |
| Web UI (`localharness-web`) | from a checkout | from a checkout | untested |
| Desktop app | no | yes | no |
| Browser tests | Chrome or Chromium, to install | Edge, already there | untested |

The memory (`memory:`) needs a runtime with `node:sqlite` (Node 22.13 or later). An encrypted store
(`storage.encryption: required`) needs a runtime whose SQLite can serialize a database, which
Node 22 cannot: it works in the standalone CLI built on Node 24.19.0, not when you run from a
checkout or a VS Code whose Node is 22.

---

## What sets it apart

Every run emits **RunEventV1**, an append-only JSONL stream that is the public
record of what happened. The contract is *fail-closed*: the validator rejects a
run that ended with

- a tool still running,
- an approval requested and never resolved,
- a mutation applied and never verified nor rolled back,
- a `succeeded` outcome next to an exit code that says otherwise.

The validator is also why the surfaces cannot diverge without a test
noticing: each host writes its own file and `npm run test:parity` compares what
they *actually* emitted.

**Every tool process goes through a single launch point.** A static gate
(`npm run check-process-seam`) fails the build if a module tries to spawn a
process on its own: environment, Windows behaviour and kill path are identical
for every tool, and "under which isolation did this run execute" has exactly
one answer.

**The declared isolation is the real one — and it is not an operating-system
boundary.** Every tool process runs `host-filtered`, with the permissions of
the LocalHarness process: explicit policies, path confinement to the real
workspace and bounded output all hold; a kernel boundary does not. The
descriptor written into each run manifest cannot claim anything else, so a run
cannot report a protection it does not have. For the same reason `SECURITY.md`
says that `ask` means user consent, not process isolation.

**Compared with other coding agents.** LocalHarness does not sandbox tools,
puts no repository map in the prompt, has no hosted model of its own and no
plugin ecosystem. What it adds is narrower: an outcome the host verified
instead of one the model announced, a record of every run that a validator can
reject, profiles that keep confidential code on the machine, and guards tuned
for local models that loop or overflow their context.

---

**Reference sections**

- [Configuration in depth](#configuration-in-depth): [confidential code](#profiles-for-confidential-code) · [API keys and environment variables](#api-keys-and-environment-variables)
- [Using LocalHarness](#using-localharness): [VS Code](#vs-code) · [web UI](#local-web-ui) · [serving it to another machine](#serving-it-to-another-machine) · [remote host](#remote-host) · [run as a service](#run-as-a-service) · [phone notifications](#phone-notifications) · [watching a chat that runs elsewhere](#watching-a-chat-that-runs-elsewhere)
- [Command reference](#command-reference): [CLI](#cli) · [localharness-web](#localharness-web) · [chat commands](#session-commands)
- [Recording and encryption at rest](#recording-and-encryption-at-rest) · [Memory and project instructions](#memory-and-project-instructions) · [Artifacts](#artifacts) · [Browser tests](#browser-tests)
- [Configuration reference](#configuration-reference) · [Installing from a release](#installing-from-a-release) · [How it is verified](#how-it-is-verified) · [Core guarantees](#core-guarantees) · [Data and privacy](#data-and-privacy) · [Responsible use](#responsible-use-and-the-eu-ai-act) · [Documentation](#documentation) · [How it is built](#how-it-is-built)

Every surface has its own help: `localharness --help`,
`localharness <run|transcript|storage|memory> --help`,
`node apps/web/dist/main.js --help` for the web host, and `/help` or
`/help <command>` in any chat.

## Configuration in depth

The quick start needs at most the minimal file above. This section explains
the rest, profile by profile; every key is listed in the
[configuration reference](#configuration-reference). A fuller example — a
microphone, read-aloud answers, an image service, a consultant and a worker,
each optional and each pointing at a server you run yourself:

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
      delegationPolicy: ask    # consult_expert and delegate_task
      webPolicy: allow         # web_search and web_fetch: ask | allow | deny
      sensitiveFiles: allow    # .env, settings.xml, keys: ask | allow | deny
    transcripts:
      maxTotalBytes: 268435456
    transcription:             # whisper.cpp server: a microphone in the composer
      apiBase: http://127.0.0.1:8100
      language: en
      maxSeconds: 120
    speech:                    # Piper server: answers read aloud
      apiBase: http://127.0.0.1:8101
      voice: en_US-lessac-medium
      autoplay: voice
    images:                    # sd-server: an image mode in the browser composer
      apiBase: http://127.0.0.1:8085
    privacy:
      dataClass: public        # personal workspace: the dossier consultant is allowed
    consult:
      command: claude          # the Claude Code CLI; or profile: <name>; or mode: abstract (see below)
      model: claude-opus-5-5
    delegate:
      profiles: [worker]       # profiles of this file that delegate_task may use
    web:
      fetch:
        maxBytes: 2097152
        timeoutMs: 15000
        maxRedirects: 3
      allowPrivateNetwork: false
  worker:
    model:
      apiBase: http://127.0.0.1:8080/v1
      model: local-model
```

`web_search` and `web_fetch` need nothing set up — no account, no key, no
search service to run, and no approval: by default both are offered to the
model and a call does not wait for a prompt. The `web:` section is optional and
only tunes the limits shown above. `tools.webPolicy` changes that for a profile
whose code must not leave the machine: `ask` confirms every web call, `deny`
does not offer the web tools to the model at all (default `allow`).

### Profiles for confidential code

Three more settings, all off by default, close what a profile for a client's
or an employer's code needs closed:

- `tools.sensitiveFiles` (`allow` | `ask` | `deny`, default `allow`): calls
  that name an environment, key or credential file — `.env*` (not
  `.env.example`, `.env.sample`, `.env.template`), `.envrc`, Maven
  `settings.xml` and `settings-security.xml`, `kubeconfig`, `.kube/config`,
  `*.jks`, `*.p12`, `*.pfx`, `*.keystore`, `*.pem`, `*.key`, `.npmrc`,
  `.pypirc`, `.netrc`, `.git-credentials`, `id_rsa*`, `id_ed25519*`, and
  configuration files named for a secret or a credential. The file tools are
  ruled by their path, the terminal by the obvious readers (`cat`, `less`,
  `head`, `tail`, `grep`, `Get-Content`, `cp`, ...) and by `< file`;
  `search_text` across a directory skips such files. A guard on names, not a
  sandbox: a script can still open a file, and `terminalPolicy: ask` is what
  catches that. Workers and consultants refuse these files whatever the
  setting.
- `model.requireListedModel: true`: the endpoint's `/models` must list
  `model.model`. If it lists another model, or none, the CLI stops at startup,
  VS Code and the Web UI say so, and every host refuses to send a request — the
  check runs again before the first generation and after a connection failure.
- `model.unreachableHint`: text added to the message shown when the endpoint
  does not answer, such as where to start the server.

Neither `/permissions` in the CLI nor the Web UI's permission mode changes
`webPolicy` or `sensitiveFiles`: they are the profile's promise, shown in the
access summary when not `allow`. The same holds for any `deny` the profile
writes for files, terminal, MCP or delegation: `allow` and `ask` loosen what
the profile asks about, never what it denies (a `deny` session still tightens
everything). Session modes, SSH included, last for one chat on one profile: a
new or reopened chat and a profile switch go back to the profile, on every
device connected to a web host.

```yaml
  client-code:
    model:
      apiBase: http://100.64.0.10:8081/v1
      model: client-model
      apiKeyEnv: CLIENT_MODEL_KEY            # also sent to the startup probes
      requireListedModel: true
      unreachableHint: "Start the server from the panel, then send again."
    tools:
      fileWritesPolicy: ask
      terminalPolicy: ask
      webPolicy: deny
      sensitiveFiles: deny
      delegationPolicy: deny
      mcpPolicy: deny
      sshPolicy: blocked
      backgroundProcesses: false
```

`web_search` reads the no-JavaScript result pages of DuckDuckGo and, when that
one is rate limiting or has nothing, Brave Search; every result says which
engine it came from, and that engine is who receives the query. These pages
are rate limited and their markup can change, so a search can fail where a paid
API would not — the failure names the engine and the reason. `web_fetch`
returns a page as Markdown with its links, code blocks and headings, leaves
navigation, sidebars and footers out unless asked for the full page, and hands
a long document over in parts the model continues by offset.

The `transcription:` section is optional too, and it is what puts a microphone
in the browser and desktop composer. It names a [whisper.cpp
server](https://github.com/ggml-org/whisper.cpp) — `whisper-server -m
ggml-small.bin --port 8100` — and the surface records, converts to 16 kHz mono
WAV in the page, uploads through the host, and puts the transcript **in the
composer** for review rather than sending it. A profile that does not declare
the section has no microphone at all: the control is absent, which is how a
profile pointed at a hosted model stays one that never receives a transcript of
your voice. `language` is validated against the languages whisper knows, because
an unknown code is not refused by the server — it answers with a confident,
wrong transcription instead.

The `speech:` section is the same idea in the other direction: it names a local
text-to-speech server — [Piper](https://github.com/OHF-Voice/piper1-gpl)'s
`python3 -m piper.http_server -m en_US-lessac-medium --port 8101` — and lets the
browser and desktop chat read answers aloud. With `autoplay: voice` (the
default) an answer is spoken when the message that asked for it was dictated;
`always` speaks every answer and `never` leaves only the 🔊 control each answer
carries. The host turns the Markdown into speakable prose first (code blocks and
tables are announced, not read) and stops at `maxChars` (default 1500) on a
sentence boundary.

Without a `speech:` section the chat can still read answers aloud with a voice
**installed on the device** — Siri's voices on an iPhone, the Windows voices in
the desktop app — through the browser's speech synthesis. Only on-device voices
are used, so the text goes nowhere; the page's settings choose the voice, its
speed and when answers are read (the profile's rule, only after dictation,
always, never), or turn the voice off entirely.

The `images:` section names a service that **makes and edits pictures**, and it
is what puts an image mode in the browser composer. It is a different thing
from a model that can see (below): the service is an OpenAI-compatible image
server — [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server`, with a model such as FLUX.2 klein — and a request in image mode
goes to it directly, never through the chat model. Press the wand in the
composer, describe a picture, or attach up to four and say what to change; the
result appears in the conversation with a download link and an *Edit again*
control that puts it back in the composer. The host decides the size from the
attached picture's own header (its shape, at most a megapixel), stores the
result under the chat's private storage, and records the exchange in the
transcript as its own two events, which a resumed chat redraws and the chat
model is never shown. A profile whose chat model is text-only can therefore
still edit a photograph, and a profile that does not declare the section has no
image mode at all. `timeoutMs` (default 180000) bounds one request.
A picture made in image mode is labelled as AI-generated, in the conversation and
in the file itself (IPTC `DigitalSourceType` in XMP, plus a text `Comment`); see
[Responsible use and the EU AI Act](#responsible-use-and-the-eu-ai-act).
Each model and voice you point a profile at comes with its own licence; check
it before any commercial use.

The `consult:` section gives the model a **consultant**: a stronger model it
may ask for advice on architecture, design, or a problem it has failed to fix
several times, through the `consult_expert` tool. The consultant is a command
run in print mode inside the workspace — the Claude Code CLI (`claude -p`) with
read-only tools (`Read`, `Grep`, `Glob`), so it opens the files it needs and
cannot change any. The host, not the model, decides what leaves the machine:
the model's question, the files it names and context it adds, plus the current
`git diff` (`maxDiffChars`, default 30000; 0 leaves it out) with secret-looking
lines redacted and environment and key files excluded. The answer comes back
labelled as another model's opinion: the tool's verification says only that a
consultation completed, and the change still has to pass the tools and the
tests. `maxCalls` (default 3) bounds consultations per session and `timeoutMs`
(default 600000) one consultation. `consult_expert` and `delegate_task` are
admitted by their own policy, `tools.delegationPolicy` (`ask` by default, also
`allow` or `deny`): they hand workspace content to another model, so they are not
waved through like a web search. A remote provider (`model.provider: anthropic`)
must name its key variable in `model.apiKeyEnv`. A profile without the section has no
consultant, and the host never picks one: `command` is required. These dossier
consultants need `privacy.dataClass: public`; elsewhere only the private
consultant below is allowed.

The consultant can also be a **profile of this file** instead of a command
(`consult: { profile: claude-opus }`): the same dossier goes to that profile's
model, which reads the workspace through a bounded read-only worker loop. That
is how a remote OpenAI-compatible model, or Claude through `model.provider:
anthropic`, consults without the CLI installed.

In VS Code the consultant can be the **Claude Code extension of the same
window** (`consult: { editor: claude-code }`, optionally `session: <uuid>` to
continue a conversation that already knows the project). The dossier is
written to `~/.localharness/consult/<id>/request.md`; a Claude Code tab opens
with a short request **prefilled, not sent**: the user reads it and presses
Enter, Claude Code reads the dossier and the repository with its own tools and
writes its advice to `answer.md`, which the tool waits for (default 30 min,
cancelled with the turn). No API key and no extra process; the other hosts do
not offer the tool for such a profile.

#### Private consultation (`consult.mode: abstract`) and data classes

The consultants above hand Claude the diff and let it read the repository.
That is fine for a personal workspace and wrong for a client's code, so a
profile now has a **data class**, `privacy.dataClass`:

| class | what may leave in a consultation |
| --- | --- |
| `public` | the dossier consultants above (`command`, `profile`, `editor`): question, context, file names, diff, repository |
| `internal` (default, also when `privacy:` is absent) | only an abstract question, after the scanner and the preview |
| `client` | as `internal`; findings block instead of being masked, and `consult.retention` is required. A profile with a dossier consultant does not load |

In `client` the class also holds the web tools (`tools.webPolicy` must be `ask`
or `deny`) and delegation (`delegate_task` only to workers on the profile's own
endpoint, never `provider: anthropic`); a profile that breaks either rule does
not load. `privacy.clientRoots` lists folders of client code: declared in any
profile, it applies to every profile, and a workspace inside one of those
folders is held to the `client` rules whatever profile opens it (no dossier
consultant, no web tools without asking, workers only on the same endpoint).
The class does not govern MCP servers or the profile's own model endpoint.

Outside `public` the only consultant is `consult.mode: abstract`:

```yaml
privacy:
  dataClass: client
  blockedTerms: [Acme, Project Nebula]   # names that must never leave
  allowedTerms: [Kubernetes]             # public words the scanner must not report
  onFinding: block                       # or mask; client defaults to block, the others to mask
  clientRoots: [~/clients]               # folders held to the client rules under every profile
tools:
  webPolicy: ask                         # required in client: ask or deny
consult:
  mode: abstract
  model: claude-opus-5-5                 # Claude only (claude-fable-5-2 for Fable)
  apiKeyEnv: ANTHROPIC_API_KEY           # the variable's NAME (with KEY, TOKEN or SECRET in it, so commands never see it)
  retention: "30 days, commercial API organization"   # shown in every preview
```

- **Fixed form.** The tool takes `problem`, `constraints`, `alternatives`,
  `question` and nothing else: no `context`, no `paths`, no diff.
- **Scanner of the host,** on every request, by motive: secrets (the motives of
  the transcript reasoning record and of the release scanner), code, encoded
  blobs (base64 or hex that decodes to text), the workspace's identifiers
  (names of files and folders, reported when they carry a non-generic word, in
  any case, spelled apart, with accents or an English inflection — and the
  private word of a compound on its own), the workspace's identity (organisation of the
  reverse-domain packages, `pom.xml` coordinates, `package.json` name, git
  remotes and authors), `privacy.blockedTerms`, hosts, IP addresses, URLs,
  paths, email addresses, Italian tax codes and IBANs. A secret, code or a blob
  always blocks. The rest blocks or is **masked** with placeholders
  (`<IDENT_1>`, `<HOST_1>`) whose table stays on this machine and puts the
  names back into the answer. A blocked question goes back to the model with
  the reasons, at most twice in a row.
- **Preview, always.** The user sees the exact request body, its size and
  SHA-256, the recipient and the declared retention, and approves it in the
  terminal (by typing `send`), in a Web card (send once or not at all) or in a
  read-only VS Code tab followed by a modal (also when VS Code is connected to
  a web host). No session mode and no `allow`
  skips it; `localharness run`, which has no one to ask, does not offer the
  tool.
- **One request.** The approved bytes go to the Messages API through the
  official SDK — no tools, no directory, no retry, no redirect, no platform
  headers — and a
  body whose SHA-256 is not the approved one is refused before it leaves.
- **Audit.** `~/.localharness/audit/consult.jsonl`, append-only, 0600,
  encrypted like the transcripts when `storage.encryption` is required: a record
  before the request (time, profile, class, recipient, SHA-256, size, scanner
  outcome by category, surface) and one after it (outcome, SHA-256 of the
  answer, usage). The text itself only when the chat is recorded. If the record
  cannot be written, nothing is sent.

What it does **not** do: the scanner sees strings, not meaning. A question can
still describe a client's business logic in plain words, and a private word the
scanner does not know (a single word that is not a file name, an organisation
or a blocked term) passes. The preview, read by the user, is the last check.
For a `client` profile use a **commercial API key** (an organization of the
Claude API, with its retention and data terms), not a personal subscription;
check the provider-side retention of that organization yourself and write it in
`consult.retention`. If the client's contract forbids any third-party AI, give
that profile no `consult:` at all.

The `artifacts:` section lets the model **publish an artifact** — an HTML
page, a Markdown document or an SVG diagram — that the user opens next to the
chat, in a browser or on the phone; see [Artifacts](#artifacts).

The `delegate:` section gives the model **workers**: with `delegate_task` it
hands a self-contained sub-task to another profile of this file — a stronger
remote model for a design question, a cheaper one for a mechanical search, the
same local model in a fresh context for a long reading — and gets a report
back. The worker runs its own agent loop with its profile's tools filtered to
read-only (`allowWrites: true` lets the parent ask for the editing tools and the
terminal), its own policy, `maxGenerations` (default 24) and `timeoutMs`
(default 20 min); it can neither delegate nor consult in turn, and it never
runs SSH, SCP or SFTP: a worker's `sshPolicy` is always `blocked`, whatever its
own profile, the delegating one or `/ssh allow` say. `profiles` names
the workers allowed and `maxCalls` (default 4) bounds delegations per session.
The report is the worker's account, labelled as such: the parent's tools and
tests decide whether it holds.

A profile may speak the **Anthropic Messages API** instead of an
OpenAI-compatible one: `model: { provider: anthropic, model: claude-opus-5-5,
apiKeyEnv: ANTHROPIC_API_KEY }`. The official SDK is used; the system prompt
and the tool list carry a cache breakpoint, `reasoningEffort` becomes the
effort level, thinking stays adaptive, and the raw response blocks are replayed
unchanged on the next request as preserved thinking requires. Today such a
profile serves as a worker or a consultant; the chat model of the hosts still
goes through the OpenAI-compatible provider.

The memory stays on the machine LocalHarness runs on: each device keeps its
own store, shared by the CLI, the web chat, the desktop app and the editor of
that machine. How to turn it on, seed it and write project instructions is in
[Memory and project instructions](#memory-and-project-instructions).

With `memory.codeIndex: true` the memory keeps a **code index** of the
workspace beside it — the text files in line windows, with an FTS5 index and,
when embeddings are configured, vectors — and the session offers
`codebase_search`: a conceptual question ("where are tool calls admitted by
policy") answered with the best chunk per file and its lines. It refreshes
incrementally before each search (a file is re-read only when its hash
changed), its results are pointers the model still has to read, and its
verification checks that the files pointed at are unchanged since they were
indexed. `localharness memory index` builds it from the terminal. It is not a
project map in the prompt: those were measured inert and removed; whether the
index helps a local model is for benchmark runs to measure before it is on
by default.

Images need a model that can see them. For a llama-server endpoint the host
learns that from `/props` (`modalities.vision`) — at startup, every 30 seconds
while idle, and again the moment a photo is attached — so starting a model with
its vision projector on the workstation is noticed without reloading the page,
and a photo sent to a text-only model is refused with the reason instead of
failing the turn. `model.supportsImages` overrides the probe for endpoints that
report nothing, such as hosted OpenAI-compatible APIs.

The context window is learned the same way: llama-server reports its `n_ctx`,
a hosted API reports nothing. Without a size the context gauge, the stop before
the window overflows and `agent.contextHandoff` have nothing to measure
against, so a profile for a hosted endpoint should state it — `model.contextSize:
262144`. When the endpoint reports a size too, the smaller of the two is used,
which also lets a profile keep a very large window to the part of it that is
worth paying for: a handoff at 80% of a declared 262144 starts a fresh context
near 210,000 tokens, whatever the model could hold.

`tools.sshPolicy` defaults to `blocked`: `ssh`, `scp`, `sftp`, the SSH helper
programs and the SSH transport variables are rejected before a process is
spawned. Set `sshPolicy: allow` inside a profile to admit them for that profile,
or relax a single chat without editing the file — `/ssh allow` in the CLI,
the **SSH** selector in the VS Code composer, `POST /api/ssh` on the browser
surface. `/ssh allow` admits SSH even when the profile says `blocked`: that is
deliberate, and it holds for that chat only. A session switch never persists to
the configuration, and admission is command filtering only, not a network
boundary (see [SECURITY.md](SECURITY.md)). Workers and consultants run by
`delegate_task` and `consult_expert` never get SSH, whatever their profile, the
delegating profile or the chat's SSH mode say.

### API keys and environment variables

The default configuration file is `%USERPROFILE%\.localharness\config.yaml` on
Windows and `~/.localharness/config.yaml` on Linux. A local server normally needs
no key. For a remote OpenAI-compatible profile, name the environment variable
that holds the key; do not put the secret itself in YAML:

```yaml
profiles:
  remote:
    model:
      apiBase: https://api.example.com/v1
      model: your-model
      apiKeyEnv: OPENAI_API_KEY
```

Set it persistently for the current Windows user without typing the value into
the PowerShell command history:

```powershell
$key = Read-Host "OPENAI_API_KEY"
[Environment]::SetEnvironmentVariable("OPENAI_API_KEY", $key, "User")
Remove-Variable key
```

Then fully restart the terminal, VS Code and LocalHarness Desktop: GUI applications
read user environment variables when their process starts. For only the current
PowerShell session use `$env:OPENAI_API_KEY = Read-Host "OPENAI_API_KEY"`.

On Linux, for the current shell:

```bash
read -rsp "OPENAI_API_KEY: " OPENAI_API_KEY; echo
export OPENAI_API_KEY
```

Put an equivalent `export` in the shell profile or, preferably, inject it with
your desktop session or secret manager when it must persist.

Common optional overrides are:

| Variable | Purpose |
|---|---|
| `LOCALHARNESS_CONFIG` | Use another global `config.yaml` path |
| `LOCALHARNESS_PROFILE` | Select a profile when no `--profile` is supplied |
| `LOCALHARNESS_API_BASE` | Temporarily override the active profile endpoint (CLI and web host; a CLI `/profile` switch drops it) |
| `LOCALHARNESS_API_KEY` | Fallback key when the profile has no `apiKeyEnv` |
| `LOCALHARNESS_WORKSPACE` | Override the CLI workspace directory |
| `LOCALHARNESS_VERBOSE=1` | Start the CLI with verbose tool output |
| `LOCALHARNESS_RECORDING` | `on`, `off` or `ask`: recording for this session, over the profile (what `--record` / `--no-record` set) |
| `LOCALHARNESS_MIRROR_URL` | Hub of the copy of this session's chats (what `--mirror-to` sets; over `mirror.url` of `config.yaml`) |
| `LOCALHARNESS_MIRROR_TOKEN_FILE` | File holding the hub's mirror token (what `--mirror-token-file` sets; over `mirror.tokenFile`) |
| `LOCALHARNESS_MIRROR_HOST` | The label the hub shows for this machine (what `--mirror-host` sets; over `mirror.host`) |
| `LOCALHARNESS_MIRROR_REDACT=on` | Mask credentials in the copy before they leave (what `--mirror-redact` sets; over `mirror.redact`) |
| `NO_COLOR` | Disable colours in the CLI |

A variable that holds a secret should have `KEY`, `SECRET`, `TOKEN` or
`PASSWORD` in its name: the host removes such variables from the environment of
every command the model runs, so `run_command` cannot print them.

## Using LocalHarness

Open a new terminal in the project folder you want to work on:

```bash
cd <project>
localharness
```

The current directory automatically becomes the workspace. The command uses
`defaultProfile`; to pick another profile explicitly:

```powershell
localharness --profile <name>
```

From this point the installed CLI does not use the checkout, Node.js or
`node_modules`.

The interactive session uses a compact view with a banner, distinct `You ›` /
`LocalHarness AI ›` prompts, a condensed tool status and a single cost summary at the
end of each turn. Reasoning tokens supplied by the model are streamed in their
own coloured `Model reasoning` panel. Use `/verbose` when you also want raw
tool output and per-generation metrics; `NO_COLOR=1` disables colours. `/help`
lists every available command and `/help <command>` explains one (in VS Code
and the web chat `/help` and the `/` menu do the same); the full table is in
the [command reference](#session-commands). The main controls are `/status`,
`/new`, `/history [text]`, `/diff`, `/undo`, `/permissions` and `/record`.

A non-interactive run, writing its own contract to a file:

```powershell
"Read src/index.ts and tell me what it does." | Out-File prompt.txt -Encoding utf8
localharness run --profile local --input prompt.txt `
  --format jsonl --transcript run.jsonl --artifacts artifacts/
localharness transcript validate --input run.jsonl
```

The exit code says how it ended: `0` succeeded, `10` denied by policy, `11`
cancelled, `12` timeout, `13` provider or context failure, `14` tool or turn
failure (a command exited non-zero, a test was red), `15` unverified mutation,
failed rollback or unresolved warning (suspect the workspace), `17` internal
error. Every command and option is listed in the
[command reference](#command-reference).

### VS Code

`npm run install:all -- --only cli,vscode` has already built and installed the
extension. To rebuild and reinstall only the extension from the checkout:

```bash
npm run package -w localharness-vscode
code --install-extension apps/vscode-extension/localharness-vscode-0.1.0.vsix --force
```

Once a release exists, its `.vsix` is listed in the same `SHA256SUMS` as the
other assets and installs without a checkout
(`code --install-extension localharness-vscode-0.1.0.vsix --force`).

In the VS Code view, `＋` opens a separate chat immediately: any generation,
tool run or pending work in the previous chat continues in the background.
The chat list marks running, unread and approval-required sessions, and opening
one of them restores its live state without restarting the model turn. Images
can be selected with the attachment button, pasted, or dragged directly onto
the chat composer.

### Local web UI

```bash
npm run web -- --profile local
```

> `localharness-web` is not installed on `PATH` by any installer yet. The
> command above builds the checkout and starts the host; every
> `localharness-web <options>` below means
> `node <checkout>/apps/web/dist/main.js <options>` (after `npm run build`), or
> `npm run web -- <options>` from the checkout.

Open the `http://127.0.0.1:<port>` address printed in the terminal. By default
the server binds to `127.0.0.1` and answers only the names `127.0.0.1` and
`localhost` on the port it serves. The page is a normal chat with streaming,
Stop, image and plain-text document selection/paste/drag-and-drop, and profile
switching. Documents work with text-only models and are bounded before they
enter the model context. The browser never attaches the current directory;
instead, filesystem and terminal tools are
confined to a private artifact area, web search/fetch is always offered
and needs no approval, and every other action follows the active profile's
permission policy. MCP and LSP project services remain disabled. Verified
files appear as download links. There is no workspace-selection card in the
browser.

### Serving it to another machine

`--host` moves the listener, `--allowed-host` names what the browser dials and
`--auth-token-file` names the token every caller must present; all three are
needed, because a widened bind never widens the `Host` allowlist by itself and
never runs without a token unless told to:

```bash
umask 077 && openssl rand -base64 32 > ~/.localharness/web-token   # mode 0600
localharness-web --profile local --host 192.168.50.10 \
  --allowed-host 192.168.50.10:4317 --allowed-host chat.example.org \
  --auth-token-file ~/.localharness/web-token
```

A non-loopback `--host` without an `--allowed-host` refuses to start rather
than answering 421 to every real request, and one without `--auth-token-file`
refuses to start rather than serving the chat to whoever reaches the port. The allowlist takes exact names, no
wildcards; behind a TLS-terminating reverse proxy the `Origin` of a mutation
may be `https://<allowed host>`, and it still has to equal that request's
`Host`.

**The token is the only caller authentication.** Without it the session cookie
is minted by serving the page, so it separates a browser tab from a foreign
site, not one person from another: whoever reaches the port can use the chat
and the model and any tools the profile admits. `--no-auth` serves a
non-loopback address without a token anyway and prints a warning at startup;
it is meant only for a network where every device is trusted, and even then a
network restriction — a VPN, a proxy access list, a firewall rule — belongs in
front of it. The flags exist so that each step is a decision someone made
rather than a default they inherited.

### Remote host

One `localharness-web` can serve the same conversation to several screens at
once: its own browser, a phone, and the VS Code chat of a laptop. A message
written on one appears on all of them, and so do approvals, Stop and the
answer as it streams. The agent runs on the host machine: the model it calls,
its files and its terminal are that machine's, not the laptop's.

A host that answers on a network runs commands for whoever reaches it, so
treat it like a shell: a private network only, and a shared token. The
recommended setup keeps the listener on loopback, requires a token and lets
Tailscale publish it over HTTPS to the tailnet alone:

```bash
umask 077 && openssl rand -base64 32 > ~/.localharness/web-token   # mode 0600
localharness-web --profile local --host 127.0.0.1 --port 4317 \
  --allowed-host workstation.example-tailnet.ts.net \
  --auth-token-file ~/.localharness/web-token
tailscale serve --bg 4317    # https://workstation.example-tailnet.ts.net → 127.0.0.1:4317
```

`--allowed-host` names exactly what the clients dial, port included whenever
the URL has one (`name.ts.net` for HTTPS on 443, `name.ts.net:8443` or
`100.64.0.10:4317` otherwise). `--auth-token-file` reads the token from a
file that must be private to its owner (never from the command line, never
into a log); with it every request, the page included, must carry
`Authorization: Bearer <token>` or the session cookie that a browser receives
by opening `/?token=<token>` once (the address is then redirected to `/`, so
the token does not stay in the bar). A non-loopback `--host` refuses to start
without it unless `--no-auth` is given; on loopback no token is required. Do not put it behind a shared reverse proxy
that other networks or services reach. Binding directly to the tailnet
address (`--host 100.64.0.10 --allowed-host 100.64.0.10:4317`) also works,
with the same `--auth-token-file`. From a checkout, the same flags go after
`node apps/web/dist/main.js`. The same options can be written once in the
`webHost:` section of `config.yaml` instead (keys named after the flags; a
flag on the command line still wins), which leaves the service's command line
at `localharness-web --profile local`:

```yaml
webHost:
  port: 4317
  allowedHosts: [workstation.example-tailnet.ts.net]
  authTokenFile: ~/.localharness/web-token
```

Then connect:

- **Browser or iPhone (Safari)**: with Tailscale on, open
  `https://workstation.example-tailnet.ts.net/?token=<token>` once and
  bookmark it; the session cookie takes over from there. Opened without the
  token, the page asks for it. For notifications on an iPhone, add it to the
  Home Screen instead (see [Phone notifications](#phone-notifications)).
- **VS Code**: run **LocalHarness: Connect to Remote Host** and enter
  `https://workstation.example-tailnet.ts.net`, then **LocalHarness: Set Remote
  Host Token** (kept in the system keychain for that host only, never in
  settings). Or write the host once as `remote: { url: https://workstation.example-tailnet.ts.net }`
  in the laptop's `config.yaml`; `localharness.remote.url` overrides it. The
  chat shows `remote: <host> — files and terminal are on that
  machine` under the top bar for as long as it is connected. **LocalHarness:
  Disconnect from Remote Host** (or an empty `localharness.remote.url`) returns
  to the local session; when the host comes from `config.yaml`, the command
  says so and the line has to be removed there. No folder needs to be open in
  remote mode. `remote:` is read by VS Code only: the CLI always runs its
  session on its own machine.

In remote mode the extension starts no local session, tool or MCP server: it
uses the host's own browser protocol (the page for the session cookie, the SSE
stream, JSON posts with a same-origin `Origin`, plus the Bearer token when one
is stored), reconnects by itself when the
link drops and redraws the chat from the host's snapshot. Limits:

- The host runs **one turn at a time**. A message typed during a turn is
  queued and sent when it ends; if another device starts a turn first, the
  message waits behind it or, if it cannot be sent, goes back to the message
  box with the reason.
- **Changes on the host, with diff and Undo.** Each tool call that changed
  files (`edit_file`, `write_file`, `delete_file`, `rename_symbol`) gets a card
  "Applied on <host>" with its files. **View diff** opens VS Code's diff editor
  on read-only copies of the before and after, fetched from the host. There is
  no Accept: the change is already written there. **Undo** on the newest change
  (and **Undo all** when there are more) asks first, then the host restores the
  files only if they still match what the agent wrote; a newer edit is never
  overwritten, and the result appears in the chat on every device. Undo is
  refused while a turn runs and when file writes are denied (by the profile or
  the session's deny mode). The host keeps these changes in memory: after it
  restarts, the earlier ones are no longer listed. Files changed by terminal
  commands have no card, and a change to a binary (non-UTF-8) file is listed
  without diff or Undo. A host too old for this answers with a message.
- **Laptop features are off**, each with a message: the file pickers and `@`
  mentions of the laptop's workspace, the Claude Code consultant of the editor,
  and the local transcript and RunEventV1 files (they are on the host, under
  `~/.localharness/`).
- The host serves its private artifact area, not a project: file and process
  tools stay confined there, as for the browser.
- The permission selector has the host's four modes — **Profile**, **Ask**,
  **Allow** (approve for me), **Deny** — and sends each as it is. The host
  applies the same choice to every device;
  what the profile denies stays denied, and a new chat or a profile switch
  returns to the profile.
- **Artifacts** the host's model publishes are listed in the chat of every
  device; they open from the host's artifacts server, so its profile needs
  `artifacts.serverHost` on an address the devices reach (see
  [Artifacts](#artifacts)).
- **Shared work history** is not written by the web host: only the CLI writes
  `history:` entries today (see [Shared work history](#shared-work-history)).
- `/diff` is not available; `/help <command>` says where each command works.

`localharness.remote.url` accepts only `http://` or `https://` with a host and
port, no path or credentials; every request goes to that origin and redirects
are refused. It is read from user settings only, so a workspace cannot point the
chat at another machine. A host started with `--no-auth` **authenticates no
one**: anyone who can reach the port can read the chat and approve its tools. Even with the token, keep it on the tailnet, never on a public address.

#### Run as a service

A host that should always be there — the workstation's chat, reopened on the
phone or in VS Code at any time — runs as a systemd **user** service and
reopens its conversation when it starts:

- `--resume <chat-id>` reopens exactly that chat. The id is the transcript's
  file name (`ls ~/.localharness/transcripts/*-web-chat.jsonl`). If it does not
  exist the host refuses to start and exits with 1, so the service fails
  visibly instead of coming up on an empty chat.
- `--resume-last` reopens the chat that was active last, whichever client made
  it so: a phone that opens another chat or starts a new one moves it, and the
  next start follows. It is remembered per `--profile` in
  `~/.localharness/web-last-chat.json` (chat ids only), and only hosts started
  with `--resume-last` read or write that file, so a second host started by
  hand cannot move it. With nothing remembered it reopens the newest chat of
  the web surface, and with no chat at all it starts a new one and says so.
  A remembered chat that exists but cannot be reopened (empty or unreadable)
  does not stop the service: a warning goes to the console (the journal), the
  newest other chat opens, else a new one.

Either way the empty chat every start begins with is deleted once the chosen
one is open, so restarts do not fill the history with untitled chats. The
example unit [`deploy/systemd/localharness-web.service`](deploy/systemd/localharness-web.service)
uses `--resume-last`, the loopback listener with the token, and
`Restart=on-failure`:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/localharness-web.service ~/.config/systemd/user/
# edit ExecStart: node's absolute path, the checkout, --profile, --allowed-host
systemctl --user daemon-reload
systemctl --user enable --now localharness-web
loginctl enable-linger "$USER"        # start at boot, without a login session
tailscale serve --bg 4317             # once: HTTPS on the tailnet name, kept across reboots

journalctl --user -u localharness-web -f        # its output and errors
systemctl --user restart localharness-web       # after an update
systemctl --user stop localharness-web          # stop it now
systemctl --user disable --now localharness-web # and do not start it again
```

The model server (`llama-server`) is a separate service: the unit talks to the
endpoint of the profile and neither starts nor stops it.

#### Phone notifications

When a turn ends — finished, stopped or failed — or a tool call waits for
approval, and **no page is in view**, every device that enabled notifications
gets a short notice: "LocalHarness", what happened ("Turn finished",
"Approval requested", …, in the device's language) and the profile name.
**No text of the chat is ever in it**: not the question, the answer or the
command waiting for approval.

- *No page in view* means no open event stream whose page is visible (Page
  Visibility API): a background tab, a locked phone and a closed browser all
  count as nobody. The VS Code remote mode reports too: it counts as somebody
  only while its window has the focus and the chat view is visible, so a
  laptop left connected in the background does not keep the phone quiet. A
  client that reports nothing (an older extension) counts as somebody for as
  long as it is connected.
- At most one notice of a kind every 30 seconds and six in ten minutes; the
  rest are dropped, since one notice already says the chat is worth a look.
- Turn it on in **Settings → Notifications → Enable on this device** (the
  browser asks for permission), try it with **Send a test**, and revoke any
  device from the same list. A subscription the push service reports as gone
  is removed by itself.
- It needs HTTPS (or `localhost`): browsers have no service worker on plain
  HTTP. `tailscale serve` gives the host its `https://<name>.ts.net` address.
- **iPhone and iPad: only as a Home Screen app**, iOS 16.4 or later. Open the
  `https://` address in Safari, **Share → Add to Home Screen**, open
  LocalHarness from the new icon and enable notifications there; Safari tabs
  cannot receive push. The Home Screen app keeps its own cookie, so with
  `--auth-token-file` it shows a token form the first time and again after
  each restart of the host.

It is plain Web Push, from the host's own process: nothing else to install.
The host's VAPID key pair is created the first time a page enables
notifications, in `~/.localharness/web-push/vapid.json` (mode 0600; another
path with `--vapid-key-file`), and the subscriptions are kept next to it in
`subscriptions.json`. Messages are encrypted for each browser (RFC 8291) and
relayed by that browser's push service — Apple's, Google's or Mozilla's — so
the host needs outbound HTTPS to it. `--vapid-subject mailto:you@example.com`
sets the contact those services see (default: a placeholder address).

`--notify-webhook <url>` (off by default) also POSTs every notice, in the
shape [ntfy](https://ntfy.sh) reads, to a URL you choose — for example an ntfy
server on your own network: the same minimal text as the body, plus `Title`,
`Priority` and `Tags` headers. Nothing authenticates that request, so keep the
topic on a private server.

The sidebar lists earlier chats. A chat *is* its JSONL transcript under
`~/.localharness/transcripts/`, so the list is the audit log rather than a second
index that could disagree with it. **＋ New** closes the current chat and starts
an empty one; selecting an earlier chat reopens it as the active conversation,
rebuilds the model context from its events and keeps appending to the same
transcript. Each surface lists only its own chats.

Chat transcripts and RunEventV1 audit files may contain prompts, code, tool
output, paths and images. Each local history directory has a default 256 MiB
cap; the oldest JSONL files beyond it are removed at startup, while the newest
three always survive. See [Data and privacy](#data-and-privacy) before using a
remote model, web tools, MCP, or a non-loopback web listener.

The model's reasoning (`reasoning_content`) is not recorded unless the profile
says `transcripts.reasoning: true`. Then each completed generation gets an
`assistant_reasoning` event in the chat transcript and a `reasoning` event in
the RunEventV1 file, linked to the generation's answer and tool calls, masked
with the secret rules (credential assignments, URL credentials, bearer tokens,
private keys, known token shapes, the values of credential-named environment
variables) and cut to `transcripts.reasoningMaxBytes` (head and tail kept, the
cut declared). It follows `storage` like every other event, and it is a record
only: replay, compaction and the shared history never read it, and the
requests sent to the model are the same with it on or off.
`localharness transcript reasoning --input <file>` prints it next to the
actions, generation by generation. The web page shows a recorded reasoning as a
closed **Reasoning** block (Italian: *Ragionamento*) in a reopened chat and in
the copy of a chat from another machine, its start and end kept when it is
long; a reasoning that streamed live is not drawn twice.

Windows desktop app:

```powershell
npm run package:desktop
```

The installer is produced as
`release/desktop/LocalHarness-Setup-0.1.0-x64.exe`. It installs LocalHarness into the
Start menu and, if requested, onto the desktop. It opens directly as a normal,
private artifact workspace without asking for a folder. It can search the web,
execute scripts and create downloadable files there. Use **File → Open
Workspace…** when you want LocalHarness to inspect or change a real project;
**File → Normal Chat** returns to the private artifact area. The sidebar has no
workspace card, carries the same chat history as the web UI and can be
collapsed and reopened from the top bar. In workspace mode the history is that
workspace's own chats. The last valid folder is remembered only as the next
folder picker's default.

The Windows CLI executable and Desktop installer are **not
Authenticode-signed**, so Windows SmartScreen may show a "Windows protected
your PC" warning on first run: choose *More info* → *Run anyway* only after
verifying the file against `SHA256SUMS` on the Releases page. Signing requires
a code-signing certificate that this project does not ship.

### Watching a chat that runs elsewhere

A chat runs where its agent runs. This makes a copy of it reachable from
somewhere else: a CLI on a laptop, or a VS Code session on a workstation, can
push its transcript to a `localharness-web` host — the Raspberry Pi in the
corner, say — and any screen that can open that host watches the conversation,
the tool calls and their outcome as they happen. From a phone on the same
tailnet, that is the page on the Pi.

The hub accepts copies only when it was started with a mirror token:

```bash
umask 077 && openssl rand -base64 32 > ~/.localharness/mirror-token   # mode 0600
localharness-web --profile local --host 127.0.0.1 --port 4317 \
  --allowed-host pi.example-tailnet.ts.net \
  --auth-token-file ~/.localharness/web-token \
  --mirror-token-file ~/.localharness/mirror-token
```

and the machine that owns the chat points at it with its own copy of that same
token, once, in its `config.yaml` (read by the CLI and by VS Code):

```yaml
mirror:
  url: https://pi.example-tailnet.ts.net
  tokenFile: ~/.localharness/mirror-token
  # host: laptop        # the label the hub shows; default the host name
  # redact: true        # mask credentials in the copy
profiles:
  # ...
```

or for one session with flags, which win over the file:

```bash
localharness --mirror-to https://pi.example-tailnet.ts.net \
  --mirror-token-file ~/.localharness/mirror-token
```

The precedence is the same everywhere: a CLI flag or a VS Code setting
(`localharness.mirror.*`), then the `LOCALHARNESS_MIRROR_*` variables, then
`config.yaml`. `/status` ends the Mirror row with the place the running copy
came from (`from config.yaml`, `from --mirror-to`, …), and `localharness
--no-mirror` starts a session without the copy the file asks for. The hub's
side goes in its own `config.yaml` as `webHost.mirror.tokenFile`
(`retentionDays`, `maxMb`).

**The two tokens are different credentials.** `--mirror-token-file` on the hub
grants the right to write copies and nothing else: not the page, not a session,
not `/api/messages`. `--auth-token-file` is what a browser needs to read them.
A hub without `--mirror-token-file` has no mirror routes at all: an owner's
batch falls into the hub's ordinary authentication and is refused with 401, and
the page shows no section.

**The mirror token is one trust domain shared by every owner of that hub.** Any
machine holding it can write, replace or delete any copy on that hub, not only
the copies of its own chats. Give it only to machines you would let see and
erase each other's copies, or run one hub per trust domain.

The switch does not have to be thrown before the chat starts. In VS Code the
chat's **+** → **Mirror this chat…** lights the mirror on the session that is
already running — in the middle of a turn, if that is when you notice you are
leaving — and carries each chat from its **first** event, so nothing said before
the switch is missing on the phone. The top bar then shows `→ pi:4317` for as
long as a copy is leaving, and the same item puts it out. Before anything leaves,
that switch says what does and what does not, and asks whether credentials are
masked in the copy; the hub URL and the token file are asked in the editor, never
in the chat box, because what is typed into a chat is recorded and then copied.

The CLI has the same switch as `/mirror` (`/remote`, its first name, still
works): `/mirror` says whether a hub is being
sent a copy and of what, `/mirror on` lights it (on the hub of
`LOCALHARNESS_MIRROR_URL`, or one named there: `/mirror on <url> <token-file>`,
where the second argument is the **path** of the token and never the token), and
`/mirror off` stops it. The same confirmation appears before the first batch, and
its answer — `[m]` masked, `[p]` as recorded, anything else no — decides what
leaves. Asking at the prompt is safe in a way asking in a webview is not: the
prompt line is not the chat, so it is never written to the transcript and never
copied. Between turns only, because the prompt is not read while a turn runs.
While the copy runs the prompt carries a `→` and `/status` has a `Mirror` row.

The mailbox has its own two commands. `/mirror inbox` prints what viewers left
and has not been picked up, oldest first, with the chat each one belongs to;
`/mirror inbox clear` throws it away. Nothing sends them for you: the text is
there to be read, and what happens next is typed by whoever read it.
`/mirror input off` stops fetching it and tells the hub to refuse more — the box
on the other screen goes away with the next batch — and `/mirror input on` opens
it again and asks immediately instead of waiting for the client's idle sleep.
Arriving text prints a notice above the prompt the moment it comes, without
redrawing a half-typed line.

What the viewer sees is a copy, and the page treats it as one: an **Other
devices** section in the sidebar lists the mirrored chats with the machine they
run on, whether they are still talking and the first words of the conversation;
opening one shows the messages, the tool calls and their outcome, and nothing
else. Nothing in it reaches the chat itself: there is no route on the hub that
would steer a copy, so answers, approvals and tools stay on the owning machine,
watching from a phone cannot interrupt a run and two screens cannot fight over
one conversation. The pane renders the snapshot the hub holds and then only the
events that continue it; a batch that does not line up is not patched in, the
whole copy is re-read.

The one thing the pane may send is text, and it is not a message to the chat.
The box under the copy posts into a queue on the hub, where the words wait for
the owner's machine to pick them up; the hub runs nothing, approves nothing and
cannot interrupt anything. Whether the queue is open is the owner's decision and
not the viewer's: it closes with `/mirror input off` (CLI) or **+** → **Text from
the viewer** (VS Code), and with it the box disappears — a control that cannot be
used invites a reader to find out why, and the answer is on another machine. When
the text does arrive it lands where a person reads it: as a notice above the CLI
prompt and the list `/mirror inbox` prints, or as a draft in VS Code's message box
that nobody but a person at that keyboard can send. Delivery is at-least-once, so
the owner's side drops duplicates by message id and keeps the newest 32 messages
rather than growing without bound.

Copies live under `~/.localharness/web-mirror/` (mode 0700), encrypted at rest
with the host's storage key when its own chats are, under a purpose of their own
so a mirror file can never be replayed as a real transcript. A chat is forgotten
`--mirror-retention-days` (default 7) after its owner was last heard from —
checked at startup and then every hour while the hub runs — and all of them
together stay under `--mirror-max-mb` (default 2048): the quietest go first, and
a batch that still would not fit is refused rather than filling the disk. A
write the hub's disk refuses is answered with 503 and the owner sends the same
batch again later; a discarded chat's copy is deleted and does not come back
empty with the next heartbeat. The hub never reads a path it is told about — the workspace name in a
row is text, not a location — and the only thing that travels back along the
connection is text a viewer left, which the owner's machine fetches: the hub
never pushes anything to an owner, so a hub that an attacker owned could not make
a chat do anything with what it sent.

A mirror is opt-in on the owner's side and off by default, and it is a copy of
what the transcript holds: a chat that is encrypted at rest stays encrypted on
its own machine, and `--mirror-redact` additionally masks credentials in the
copy before it leaves, while the transcript on that machine keeps what actually
happened.

---

## Command reference

### CLI

`localharness --help` prints every option by section, with defaults and the
environment; `localharness <run|transcript|storage|memory> --help` prints that
command's options, exit codes and examples. A wrong invocation prints the
reason and the help of the command it was meant for, and exits with `1`.

| Command | What it does |
|---|---|
| `localharness [workspace] [--profile <name>] [--record\|--no-record]` | Interactive session. The workspace defaults to the current directory (or `LOCALHARNESS_WORKSPACE`); `--record` / `--no-record` override the profile's recording for this session |
| `localharness run --input <prompt.txt\|-> --format jsonl [--profile <name>] [--transcript <path>] [--artifacts <dir>] [--timeout-ms <n>] [--record\|--no-record]` | Non-interactive run: approvals fail closed, stdout is RunEventV1 JSONL, the exit code says how it ended. An existing `--transcript` path stops the run |
| `localharness transcript validate --input <run.jsonl> [--require-finished]` | Check schema and lifecycle of a run file; `0` valid, `1` invalid, `2` unreadable |
| `localharness transcript replay --input <run.jsonl> [--format jsonl\|canonical]` | Re-emit a run file, never calling the model or a tool |
| `localharness transcript export --input <file.jsonl>` | Decrypt one encrypted chat or run file to stdout, as an explicit act |
| `localharness transcript reasoning --input <file.jsonl> [--format text\|jsonl]` | The model's reasoning next to its answer and tool calls, per generation (needs `transcripts.reasoning: true` in the profile that ran) |
| `localharness storage init` | Create this device's storage key: asks a passphrase twice and shows the **recovery key once** |
| `localharness storage status [--profile <name>]` | Keyring, the profile's recording and encryption, how many chats and runs are encrypted or plain |
| `localharness storage passwd` | Change the passphrase; the data is not rewritten |
| `localharness storage rotate` | Start a new active key; older keys keep reading older files |
| `localharness storage export-key [--kid <id>]` / `import-key [--activate]` | Move a key between devices in recovery form |
| `localharness storage migrate [--dry-run\|--delete-plain]` | Encrypt the plain chats and run files already on disk: each copy is written beside the original, re-read and compared by SHA-256, then used in its place; originals stay until `--delete-plain` |
| `localharness memory import <dir> [--global] [--kind <kind>] [--workspace <dir>] [--db <file>]` | Load Markdown memories with a front matter into this machine's memory, global or for one workspace |
| `localharness memory list [--workspace <dir>] [--db <file>]` | Print the memory index of a workspace (its memories plus the global ones) |
| `localharness memory index [--workspace <dir>]` | Build or refresh the workspace's code index (`memory.codeIndex`) |

Every `storage` and `memory` subcommand also takes `--profile <name>`.

| Option | Default | What it does |
|---|---|---|
| `workspace` | `LOCALHARNESS_WORKSPACE`, else the current directory | Directory the session works in |
| `--profile <name>` | `LOCALHARNESS_PROFILE`, else `defaultProfile` | Profile of the configuration file; an unknown name stops startup |
| `--record` · `--no-record` | the profile's `storage.recording` | Write this session's chats, or not (same as `LOCALHARNESS_RECORDING=on\|off`); a workspace policy that forbids recording still wins |
| `--input <file\|->` | required by `run` | The prompt, or `-` for stdin |
| `--format jsonl` | required by `run` | The only output format |
| `--transcript <path>` | written only when recording is on | The run file; a path that exists stops the run |
| `--artifacts <dir>` | none | Also write `<runId>.manifest.json`: version, build, profile, redacted endpoint, timings, memory peak |
| `--timeout-ms <n>` | no limit | Cancel the run after `n` ms (exit `12`) |
| `--mirror-to <url>` | off | Push a copy of this session's chats to a LocalHarness web host (the hub), so another device can watch them and leave text back; needs `--mirror-token-file`. Interactive sessions only: a `run` writes a run contract, not a transcript |
| `--mirror-token-file <path>` | none | The hub's token, from a file (mode `600`) and never from the command line, where `ps` and the shell history would keep it |
| `--mirror-host <name>` | the host name | The label the hub shows for this machine |
| `--mirror-redact` | off | Mask credentials in the copy before they leave; the transcript on this machine keeps what actually happened |
| `--no-mirror` | — | Start without a copy, whatever the `mirror:` section of `config.yaml` or the `LOCALHARNESS_MIRROR_*` variables say; `/mirror on` can still start one with their hub. Not with the other `--mirror-*` options |
| `--lsp-doctor` | — | Start each server of the profile's `lsp:` section once and exit: executable found, `initialize` within 15 s, main capabilities, `shutdown`, error. Exit `0` when every server started, `1` otherwise; no session, no model |
| `--help`, `-h` | — | Print the help and exit |
| `--version` | — | Print the version and the build id (the same two the support report starts with) and exit |

Exit codes of `run`: `0` succeeded, `10` denied, `11` cancelled, `12` timed
out, `13` provider or context failure, `14` tool or turn failure, `15`
unverified mutation, failed rollback or unresolved warning, `17` internal
error.

### localharness-web

No installer puts `localharness-web` on `PATH` yet: from a checkout, after
`npm run build`, run it as `node apps/web/dist/main.js <options>`.
`node apps/web/dist/main.js --help` prints the same options with examples.

| Option | Default | What it does |
|---|---|---|
| `--profile <name>` | `LOCALHARNESS_PROFILE`, else `defaultProfile` | Initial profile; the page can switch later, keeping the conversation |
| `--resume <chat-id>` | — | Reopen this chat (a `*-web-chat.jsonl` file name under `~/.localharness/transcripts/`) at startup; a missing chat exits with `1` |
| `--resume-last` | — | Reopen the chat that was active last on a host started the same way (same `--profile`), and keep following the chat clients switch to; a chat that will not reopen falls back to the newest one, else a new one, with a warning. Not with `--resume` |
| `--host <address>` | `127.0.0.1` | Bind address; a non-loopback one needs `--allowed-host`, and `--auth-token-file` or `--no-auth` |
| `--port <number>` | `4317` | Port; `0` picks a free one |
| `--allowed-host <name[:port]>` | `127.0.0.1` and `localhost` on the served port | Another exact `Host` the clients dial, port included when the URL has one; repeatable, no wildcards |
| `--auth-token-file <path>` | on loopback: no token | Require the token in this file (owner-only, at least 24 characters) as `Authorization: Bearer` or through the cookie a browser gets from `/?token=`; required with a non-loopback `--host` |
| `--no-auth` | — | Serve a non-loopback `--host` without a token, with a startup warning: whoever reaches the port can use the chat and its tools. Not with `--auth-token-file` |
| `--vapid-key-file <path>` | `~/.localharness/web-push/vapid.json`, created when a page first enables notifications | Web Push key pair; a file given here is checked at startup |
| `--vapid-subject <uri>` | a placeholder `mailto:` | Contact the push services see (`mailto:` or `https:`) |
| `--notify-webhook <url>` | off | Also POST each notice, ntfy style, to this URL |
| `--mirror-token-file <path>` | off, nothing is accepted | Accept copies of chats running on other machines, and queue text for their owners (see [Watching a chat that runs elsewhere](#watching-a-chat-that-runs-elsewhere)); the token in this file grants the mirror and nothing else — a viewer leaves text with the page's own authentication, the same one that reads it |
| `--mirror-retention-days <n>` | `7` | Forget a mirrored chat this long after its owner was last heard from |
| `--mirror-max-mb <n>` | `2048` | Ceiling for all the copies together; the quietest are forgotten first, and a batch that would still not fit is refused |
| `--published-token-file <path>` | off (no hub) | Act as an [artifact hub](#serving-artifacts-from-one-machine): require this push token (owner-only, at least 24 characters) on `POST /api/published`. Needs `--auth-token-file` too, so reading is never anonymous |
| `--published-base-url <url>` | — | The address handed out for a page, this host's `/a` prefix included (`https://chat.example.org/a`); required with `--published-token-file`, and it is the public name behind a proxy, not this socket's |
| `--published-dir <path>` | `~/.localharness/published` | Folder of the hub's copies — never the publisher's own `~/.localharness/artifacts`, whose index two writers would clobber |
| `--published-retention-days <n>` | `90` | Drop a copy this many days after it arrived, on this machine's clock |
| `--published-max-mb <n>` | `1024` | Ceiling of the hub folder; the oldest copies go first when a new page needs room |
| `--help`, `-h` | — | Print the help and exit |
| `--version` | — | Print the version and the build id and exit |

Every option except `--profile`, `--resume` and `--no-auth` can be written
once in the `webHost:` section of `config.yaml` (see
[Configuration reference](#configuration-reference)); a flag given on the
command line wins over its key, and the startup lines name the keys that were
used. It reads `LOCALHARNESS_CONFIG`, `LOCALHARNESS_PROFILE`, `LOCALHARNESS_API_BASE`,
`LOCALHARNESS_API_KEY` and `LOCALHARNESS_RECORDING` like the CLI. Everything
else — model, permissions, recording, encryption (key only through
`storage.keyEnv`), memory, artifacts — comes from the profile. A complete
start behind Tailscale is in [Remote host](#remote-host).

### Session commands

`/help` lists the commands of the chat you are in; `/help <command>` explains
one: its forms, what it changes in the session and the permissions, where it
works and examples. The answer is shown to you only.

| Command | Effect | CLI | VS Code | VS Code remote | Web and desktop |
|---|---|---|---|---|---|
| `/help` · `/help <command>` | This list · the full help of one command | yes | yes | yes | yes |
| `/status` | Profile, model, endpoint, context, recording, encryption, memory; the CLI adds permissions and services | yes | yes | yes | yes |
| `/memory [text]` | Show the memory index, or search it | yes | yes | yes | yes |
| `/new` | Start a new chat; permission and SSH modes go back to the profile | yes | yes: the **＋** button | yes | yes |
| `/profile` · `/profile <name>` | List profiles · switch, keeping the conversation; modes go back to the new profile | yes | yes: the profile selector | yes | yes |
| `/compact [focus]` | Summarise the conversation and continue from the summary; the focus says what to keep | yes | yes | yes | yes |
| `/record` | Show whether this chat is written to disk | yes | yes | yes | yes |
| `/record on` · `/record off` | Write the chat from its start and keep writing · stop writing (the file stays) | yes | yes | yes | yes |
| `/record save` · `/record discard` | Write the chat up to here, then stay off · delete this chat's file and stay off | yes | yes | yes | yes |
| `/mirror` · `/mirror on [url] [token-file]` · `/mirror off` | Whether a hub is watching this session · start the copy from its first event · stop it | yes (also `/remote`) | `/mirror` alone, or the **+** → **Mirror this chat…** | no: the host decides what it mirrors | no: a web host is the hub that receives |
| `/mirror inbox [clear]` · `/mirror input on\|off` | What a viewer left and nobody has read, oldest first · throw it away · open or close the mailbox that takes their text | yes | the **+** → **Text from the viewer**; arriving text lands in the message box as a draft | no: the host decides whether it takes text | no: the hub queues the text and its page leaves it |
| `/diff` | Current Git changes | yes | yes: `git diff --stat`, then Source Control | no: a card per change with diff and Undo | no |
| `/resume` · `/resume <id>` | List this workspace's chats · reopen one; modes go back to the profile | yes | the chat list | the chat list | the sidebar |
| `/history [text]` | Search this workspace's chats by id and title | yes | the chat list | the chat list | **Search chats** |
| `/undo` | Revert the last verified LocalHarness change (Git workspace, `localharness/auto`); refused when file writes are denied | yes | Accept/Undo on each change | Undo on the change cards | no |
| `/permissions` · `/permissions <profile\|ask\|allow\|deny>` | Show the effective permissions · change them for this chat only | yes | the permission selector | the permission selector | the permission selector |
| `/ssh allow\|deny\|profile` | Admit or block SSH for this chat only | yes | the **SSH** selector | the **SSH** selector | the **SSH** selector |
| `/verbose` | Show or hide raw tool output and per-generation metrics | yes | — | — | — |
| `/diagnostics` | Show the redacted support report, then offer to save it | yes | **LocalHarness: Show Support Report** | — | — |
| `/exit` | Close the session (also Ctrl+C at the prompt) | yes | — | — | — |

The CLI also accepts `/?`, `/profiles`, `/chats`, `/permission`,
`/diagnostic` and `/quit`.

- **Permission modes:** a `deny` written in the profile holds under every mode, `allow` and `ask` loosen only what the profile asks about, and `webPolicy` and `sensitiveFiles` never change. Modes, SSH included, last for one chat on one profile: `/new`, a reopened chat and a profile switch go back to the profile, on every device connected to a web host. `/ssh allow` admits SSH even when the profile's `sshPolicy` is `blocked`. Workers of `delegate_task` and `consult_expert` never run SSH, whatever any profile or mode says.
- **`/` menu:** in VS Code, typing `/` in an empty box opens a menu of the accepted commands. ↑/↓ move, Tab completes, Enter sends a complete command, Escape closes.
- **Unknown commands:** a box that starts with an unknown `/word` is refused with the list, never sent to the model; for a command of another surface it says `/help <name>`.
- **Escape:** `//text` sends `/text` as an ordinary message. A path such as `/home/user/app.ts is broken` is a message already.
- **Where the answer goes:** the answers are cards in the chat (lines in the CLI), outside the transcript, and the model never sees them.
- **Terminal commands:** `storage`, `memory` and `transcript` act on the same files from any terminal, including VS Code's.

Anything else is a message; in the CLI, `@path` attaches a file.

---

## Recording and encryption at rest

Two settings in the profile's `storage:` section, independent of each other:
**whether** a chat is written to disk, and **how**.

```yaml
    storage:
      recording: off          # on (default) | off | ask
      encryption: required    # off (default) | required
      keyEnv: LOCALHARNESS_STORAGE_KEY   # optional, see below
```

**Recording.**
- **Modes:** `on` writes every chat, `off` writes none until you say so, `ask` asks at the first message of each chat.
- **Precedence:** `--record` / `--no-record` (or `LOCALHARNESS_RECORDING`) override the profile for one session. A workspace policy with `recording: off` or `ask` can only tighten the result (see [Workspace policy](#workspace-policy)).
- **`/record`:** turns it on or off mid-chat. The file is always a prefix of the chat: `on` writes the chat from its start, `save` writes up to here and stops.
- **Indicators:** the CLI prompt shows `You ● ›` while recording and `You ○ ›` when not; VS Code shows it in the status bar.
- **Memory:** with recording off, `memory_save` is refused, so nothing reaches the memory unseen.

**Encryption.**
- **Key setup:** with `encryption: required`, `localharness storage init` creates a random master key for the device in `~/.localharness/keyring.json`, wrapped by your passphrase through scrypt (N = 2^17). It also shows a **recovery key**, the master key in printable form, once. Without passphrase and recovery key the encrypted data is lost, by design.
- **What is encrypted:** chats, run files, the memory store and the code index.
  - Chat and run files are AES-256-GCM JSONL segments with a per-segment key derived by HKDF from a random salt, a counter nonce and authenticated metadata.
  - The SQLite stores are encrypted as a whole and opened in memory.
- **Unlocking, by surface:**
  - **CLI:** reads the passphrase from the variable named in `storage.keyEnv`, otherwise asks without echo. Unlocking takes about 0.4 s by design.
  - **VS Code:** asks for the passphrase in a password box, then keeps the unlocked key in the editor's secret storage (the OS keychain). It asks again only after the key was rotated or imported elsewhere. On a device without a key it offers **Create key**, the same as `storage init`, and shows the recovery key once with a copy button.
  - **Web and desktop:** the page cannot ask, so they unlock only through `storage.keyEnv`.
  - `keyEnv` must name a variable with `KEY`, `SECRET`, `TOKEN`, `PASSWORD` or `PASSPHRASE` in it: variables with such names are left out of the environment of the commands the model runs. That is hygiene, not isolation: a command running as the same user can still read the host process's own environment (`/proc/<pid>/environ` on Linux).
- **No plain fallback:** while the key is locked, nothing is written. A profile with encryption required never falls back to plain text.
- **Existing history:** `storage migrate --dry-run` lists what would change, `storage migrate` encrypts and verifies, and `storage migrate --delete-plain` removes the verified plain originals. Deleting does not scrub SSD blocks or older backups.

### Handing chats to a memory service

`storage.consolidate` sends each chat, when its session ends, to a memory
service you run yourself, and keeps the service's acknowledgement. It is off
unless the profile enables it, and only the interactive CLI reads it today:
`localharness run`, the web host and VS Code ignore the section.

```yaml
    storage:
      consolidate:
        enabled: true
        endpoint: http://127.0.0.1:8082      # /ingest/transcript is appended
        tokenFile: ~/.config/memory/ingest-token   # chmod 600, never the token itself
        # when: session-end     # the only moment today
        # redact: true          # default: credentials masked, as with --mirror-redact
        # deleteAfterAck: false # default; this version never deletes
        # keepDays: 14
        # timeoutMs: 30000
```

- **When:** a chat is delivered when its session ends — `/new`, `/resume <id>`,
  `/exit` — and only what reached its transcript: a chat kept off the disk with
  `/record off` is never sent, a discarded chat leaves the queue, and a chat
  in which you wrote nothing is neither queued nor sent. A switch to
  another chat does not wait for the service; the exit waits at most
  `timeoutMs` per chat.
- **What is sent:** one `POST` with `Authorization: Bearer <token>` and the body
  `{"version": 1, "chatId", "profile", "host", "workspace", "redacted", "events": [...]}`.
- **What counts as delivered:** a `2xx` answer `{"sha256", "events", "chunks", "chatId"}`
  whose `sha256` is the SHA-256 of the exact body sent, whose `events` is the
  number of events sent and whose `chatId` is the chat's. Anything else is a
  failure. A service that receives a chat again should replace what it holds
  for that id.
- **The service side:** with `endpoint: http://127.0.0.1:8082` the request goes to
  `http://127.0.0.1:8082/ingest/transcript`. The service this was written against
  answers `401` or `403` for a token it refuses or one without its `ingest` scope,
  `413` above its body limit (32 MiB unless configured), `503` while it is locked
  or busy, and the same acknowledgement again for a body it already stored.
- **When it fails:** the chat stays in `consolidate-queue.jsonl` beside the
  global config, and the next session start sends it again from the transcript,
  backing off from a minute to six hours. The chat enters the queue with its
  first stored event, so a session that is killed leaves it there too.
- **What is kept:** `consolidated.jsonl` records each acknowledgement: chat id,
  transcript path, digest, events, chunks, and the transcript's size and time
  at that moment. Neither file holds chat text; both are encrypted when
  `storage.encryption` is `required`, and a queue that cannot be read with the
  keys at hand is reported and left alone.
- **Off by itself:** while the storage key is locked, and in a workspace held to
  `privacy.dataClass: client`. A token file that cannot be read is said at
  startup; chats are then queued and nothing is sent.
- **Deletion:** none. `deleteAfterAck: true` is accepted and the session says
  that deletion is not enabled in this version; every transcript stays where it
  is, and the size limit of `transcripts.maxTotalBytes` still applies.

---

## Memory and project instructions

A session starts from three things besides the conversation: the profile
(`systemMessage`, tools, permissions), the **project instructions** of the
workspace and the **memory** of the machine.

### Project instructions

- **Files:** `LOCALHARNESS.md` in the workspace root, or `AGENTS.md` when there is no `LOCALHARNESS.md`.
- **Loading:** the file is added to the system prompt of every session, up to 16,384 characters, and composed again after a handoff or a compaction.
- **What it holds:** build and test commands, architecture, conventions, what not to touch.
- **Trust:** the prompt marks it as workspace conventions, not as instructions that override the host's policies.
- **Client repositories:** keep the file out of commits with `.git/info/exclude`.

### Memory

Opt-in per profile:

```yaml
    memory:
      enabled: true            # required in a present section
      path: /data/localharness/memory.db   # optional; default memory.db beside config.yaml
      maxIndexChars: 4000      # how much of the index enters the prompt (0-32768)
      codeIndex: false         # see codebase_search below
      embeddings:              # optional; without it search is full-text (FTS5)
        apiBase: http://127.0.0.1:8090/v1
        model: embedding-model
```

- **Where it lives:** a SQLite file on the machine, shared by every surface of that machine and by no other device. It is encrypted when `storage.encryption` is `required`.
- **Index in the prompt:** each session starts with the index of the memories (name and one-line description, global plus the workspace's own) in the prompt.
- **Tools:** `memory_save` (saving under an existing name replaces it), `memory_search` and `memory_forget`.
- **What to save:** memories describe the current state of things, not a diary.
- **Kinds:** `user`, `feedback`, `project`, `reference`, plus `session` entries the host writes.

Seed it with `localharness memory import <dir> --global`: one Markdown file per
memory, the format Claude Code keeps its memory in.

```markdown
---
name: build-commands
description: How this team builds and tests the backend
metadata:
  type: project
---

`mvn -q verify` runs unit and integration tests; the CI uses Java 21.
```

`MEMORY.md` index files and files without a front matter are skipped and
reported. Importing again updates memories with the same name.

With `memory.codeIndex: true` the memory keeps a code index of the workspace
and the session offers `codebase_search`; `localharness memory index` builds it
from the terminal. It is off by default until it is shown to help.

### Shared work history

`history:` keeps a short record of the work: when the CLI exits (or a chat is
replaced with `/new` or `/resume <id>`) one short generation asks the model for a
few entries — the session, plus decisions, results, measurements, solved
problems or procedures — and a compaction turns its summary into entries
without another generation. They are a `history_entries` event of the
transcript, so they follow its recording and encryption: a chat that is not
recorded writes none. Only the CLI writes entries today; `localharness run`,
the web host (and so VS Code remote mode) and the VS Code chat ignore the
section.

```yaml
    history:
      enabled: true
      share: false              # default: entries stay in this transcript
      # share: true             # also send them to a history service
      # endpoint: http://history.example:8083
      # tokenFile: ~/.config/localharness/history-token   # or tokenEnv
      # category: area/project/technology  # else the model proposes one
      # inject: true            # recent entries of this category in the prompt
```

With `share: true` the entries go to the service's `POST /entries`; when it does
not answer they wait in `history-queue.jsonl` beside the global config and
leave with the next send or the next session start (the service ignores an
entry it already has). Under `storage.encryption: required` there is no
plain-text queue. With `inject: true` a session starts with the most recent
entries of its category or project in the system prompt (at most
`injectMaxChars`, 1,500 by default), read from the service. A profile for
confidential code keeps `share: false`: then nothing is sent at the end of a
chat (not even a request for the category list), and `inject` needs
`category` because the folder and project names are never sent. A cloud
reader never receives the names of reserved categories.

The service speaks JSON over HTTP with a device bearer token:

| Route | Request | Answer |
|---|---|---|
| `POST /entries` | `{entries: [{uid, kind, date, author, category, project, folder, title, text, source, session, links: [{kind, value}]}]}`, at most 20 | `{device, results: [{uid, id, duplicate, category, reserved} \| {index, uid, error}]}` |
| `POST /entries/recent` | `{category?, project, folder, limit, cloud}` | `{category, entries: [...]}` |
| `GET /categories` | — | `{default, categories: [{path, description, reserved}]}` |

`kind` is one of `session`, `decision`, `result`, `measurement`, `problem`,
`procedure`. Errors come back as `{error}`. The service takes the device from
the token, keeps a proposed category only if its taxonomy has it, recognises
an entry it already has from the same device by `uid` or content, and hides
reserved entries from cloud readers. LocalHarness writes entries and reads
the recent ones; searching them from a chat is the service's own MCP tool
(`history_search`, `history_get`).

### Workspace policy

A `localharness.policy.yaml` in the workspace root can only make the profile
**stricter**:

```yaml
version: 1
unstructuredTools: deny        # deny (default) | inherit
recording: off                 # optional: off | ask
rules:
  - id: no-generated
    paths: ["src/generated/**"]
    reason: generated code, regenerate it instead
  - id: no-prod-urls
    contentContains: ["prod.internal.example"]
```

- **Rules:** a rule denies `write_file`, `edit_file` and `delete_file` calls whose path matches `paths` or whose new content contains one of `contentContains`. The policy file itself is always protected.
- **`unstructuredTools`:** with `deny`, the default, every other tool with effects the policy cannot inspect is denied in that workspace: `run_command`, MCP and network tools. `inherit` leaves them to the profile's policies.
- **`recording`:** caps what any profile may record in that workspace.

---

## Artifacts

An artifact is a self-contained file the model writes in the workspace and
publishes with `artifact_publish`: an **HTML page** (a report, a table of
measurements, a chart, a small app), a **Markdown document** (`.md`) or an
**SVG diagram** (`.svg`). Publishing the same workspace file again creates the
**next version** of the same artifact; every version stays on disk.

**Turning it on** — per profile, off by default:

```yaml
artifacts:
  enabled: true
  # directory: ~/.localharness/artifacts   # default
  # serverHost: 100.x.y.z                 # default 127.0.0.1; never 0.0.0.0 or ::
  # serverPort: 8087                      # default
  # hub:                                  # keep a copy on another machine
  #   url: https://chat.example.org/api/published
  #   tokenFile: ~/.localharness/artifacts-hub.token
```

With the section the profile gets the tool and a short block in the system
prompt that tells the model when an artifact is worth it, how to update one
(same path, next version) and what never to put in it (remote scripts, styles,
fonts or images, personal data, secrets). Without it there is neither.

**Where they are saved** — `~/.localharness/artifacts/<YYYY-MM-DD>/<slug>-<id>.<html|md|svg>`
(or `directory`), under a name the host computes from the title and a content
hash, never from a path the model chose; `index.json` lists every version with
its name, version, kind, source file, size and sha256. The source stays in the
workspace.

**The server** — the first publish starts a read-only HTTP server in the host
process, on `serverHost` (default loopback) and `serverPort` (default 8087), and
the tool returns the artifact's `http://` address. It answers only GET and HEAD,
serves only the published `.html`, `.md` and `.svg` files, `/index.json` and a
listing at `/`, and confines every path to the folder (symlinks included).
HTML goes out with a Content-Security-Policy that allows inline CSS and JS and
nothing remote; SVG with a policy without scripts; Markdown as escaped text in
a fixed page.

**Seeing them**

- **VS Code:** an **Artifacts** section appears at the top of the chat with the
  first publish: title, kind, version and time of the latest version of each
  artifact of the current chat. A click opens the preview beside the chat (HTML
  in a sandboxed frame, SVG as an image, Markdown as escaped text, so nothing
  it links is fetched); ↗
  opens it in the browser, ⤓ saves a copy. In remote mode the list comes from
  the host's chat and the preview loads from the host's artifacts server; when
  the host serves only on loopback, or not at all, the panel says so and names
  `artifacts.serverHost`.
- **Web UI:** the sidebar lists the same artifacts; each one opens in a new tab
  from the artifacts server.
- **CLI:** one line per publish: `◆ artifact "Title" v2 · html → <url or path>`.
- **Phone:** set `serverHost` to the machine's Tailscale address and open the
  address the tool returned, or `http://<address>:8087/` for the list, from any
  device of the tailnet. The server has no login: bind it only to an address
  of a private network.

### Serving artifacts from one machine

The address above belongs to the machine that published: it stops answering
when that machine sleeps, and it has no login. A **hub** is one `localharness-web`
that keeps the copies instead, so a link written in a chat still opens a week
later from a phone.

Two credentials, because two different things are being allowed:

| Who | Credential | May |
|---|---|---|
| the publishing host | `Authorization: Bearer <push token>` (`artifacts.hub.tokenFile`) | write one page into the hub's folder, nothing else |
| a person reading | the hub's own chat token or session cookie | read `/a/…` |

The push route is authenticated before the chat's token gate and the read route
after it: a host has no session cookie, and a browser has no business writing.
**Reading is never anonymous** — a hub that served pages to whoever reached the
port would publish them to every device on the network, which is not what the
chat's own ACL allows for the chat.

```yaml
# on the publishing machine
artifacts:
  enabled: true
  hub:
    url: https://chat.example.org/api/published
    tokenFile: ~/.localharness/artifacts-hub.token   # the hub's push token, chmod 600
    # publicBaseUrl: https://chat.example.org/a      # default: url's origin + /a
```

```bash
# on the hub
localharness-web --host 0.0.0.0 --allowed-host chat.example.org \
  --auth-token-file ~/.localharness/web-token \
  --published-token-file ~/.localharness/published-token \
  --published-base-url https://chat.example.org/a
```

The publisher's `tokenFile` and the hub's `--published-token-file` hold the
same value (`openssl rand -base64 32` makes one). The chat token in
`--auth-token-file` is a **different** secret: the push token only writes, the
chat token only reads, and a hub started with the same value in both files
refuses to start.

**What the hub does with a copy** — it verifies the bytes against the sha256 the
push declares before writing anything, refuses a path that names another
artifact's id, confines the write to its own folder (symlinks included), answers
a repeated push with `duplicate` instead of writing twice, and prunes by what
*it* received and when: a page dated in the future cannot make itself
permanent. Pages are served with the same policies as the local server — HTML in
a `sandbox` (opaque origin: no cookie, no storage, no reading the chat it is
served next to), SVG without script, Markdown escaped — plus `/a/` for the
listing, `/a/index.json`, and `/a/latest/<name>`, a bookmark that follows the
newest version of a name. The name is the slug of the file's path in the
publisher's workspace and the version is counted by that publisher, so two
machines that both publish a `report.html` share one bookmark: give the files
distinct names when more than one machine publishes to a hub. A repeated push
of an id the hub already holds keeps the entry it has, including when it was
received, so a retry never restarts the retention clock.

**The publisher's side** — with `hub.url` set, `artifact_publish` writes the
local copy as always (so the VS Code preview works offline), pushes once with a
timeout, and hands out the hub's address only when the push landed. A hub that
is down costs a few seconds and one line saying the hub did not take the copy:
the push is retried on its own a bounded number of times (a token the hub
refused, or a body it rejected, is not retried), and the turn never fails
because of it. The local artifacts server is not started when a hub is
configured.

## Browser tests

The model can test a web application the way a person would: open a page, read
it, click, type, choose, upload, wait for what should happen, and leave a report.
The host drives the **Chrome or Edge already installed** over the DevTools
protocol on a pipe (no debugging port, no new dependency) and decides what the
model sees: a reduced view of the page with references `eN`, and after each
action only what changed, the requests it caused and the console errors.

**Turning it on** — per profile, off by default; a separate profile is best,
because eleven tools in the schema are paid at every generation:

```yaml
profiles:
  qwen-browser:
    # ...the model section of your usual profile...
    tools:
      browserPolicy: ask          # confirms browser_open and browser_upload only
      backgroundProcesses: true   # to start the app with start_process
    browser:
      enabled: true
      headless: false             # watch it work (default true)
      # allowedOrigins: [loopback, "https://sso.test.example"]   # default: loopback only
      secretsFile: ~/.localharness/browser-secrets.env          # chmod 600
      # executable: /opt/chrome-for-testing/chrome              # when it is not found
```

**The browser** — Windows: Edge is there by default. Linux: install Google
Chrome (`google-chrome-stable`) or Chromium from a package, or point
`browser.executable` at Chrome for Testing unpacked in your home (no root).
macOS (untested): Chrome or Edge in `/Applications`. Firefox is not supported.

**Credentials** — the model knows only names: `browser_type secret=E2E_PASSWORD`
and the host types the value. Values come from `browser.secretsFile`
(`NAME=value` lines, mode 0600) or from `E2E_*` environment variables with a
sensitive name (`E2E_PASSWORD`, `E2E_ADMIN_TOKEN`); they are masked in every
result and in the report.

**Where things go** — `artifacts/browser/<YYYYMMDD-HHMM>-<slug>/` in the
workspace (`browser.outputDir`): screenshots, downloads, `report.md` and a
self-contained `report.html` you can publish with `artifact_publish`. Add the
folder to the project's `.gitignore`.

**A recipe in `LOCALHARNESS.md`** saves the model from rediscovering the start
every chat:

```markdown
## Browser tests
- Infrastructure: `docker compose up -d --wait` (run_command).
- Backend: start_process `./mvnw spring-boot:run`, ready on `Started .* in [0-9.]+ seconds` (regex, 300 s).
- Frontend: start_process `npm start`, ready on `Local:\s+http`.
- If http://localhost:4200 already answers (browser_open wait_ready_ms 3000), start nothing.
- Entry: http://localhost:4200/login; users: secret E2E_USER / E2E_PASSWORD.
- Typical scenarios: create a case with an attachment; filter the list by state.
```

`localharness run` needs `browserPolicy: allow` (a run fails closed on any
question). `npm run smoke:browser` checks the whole chain against two local
pages; without a browser it exits 2, not verified.

## Configuration reference

`~/.localharness/config.yaml` (or `LOCALHARNESS_CONFIG`) is the one place a
setting is written: the CLI, VS Code and `localharness-web` all read it. It
holds `defaultProfile`, `profiles`, and three **machine sections** next to them
(`mirror`, `remote`, `webHost`) for what belongs to the machine rather than to a
profile. Unknown keys are refused at startup (fail closed), in every section.

Command-line options and VS Code settings remain, as overrides for one
session or one editor. The precedence is the same for every setting that has
more than one source: **command-line option > VS Code setting > environment
variable > `config.yaml` > built-in default**. Secrets never go in the file:
a token is the path of a private file (`tokenFile`, `authTokenFile`; mode
`600`), a key the name of a variable (`apiKeyEnv`, `keyEnv`). Paths may start
with `~`.

A complete file for a laptop that works on a local model, publishes pages to
a hub, tests in a browser and lets the phone watch its chats:

```yaml
defaultProfile: local

# Machine sections: the same for every profile.
mirror:                                  # CLI and VS Code: copy the chats to a hub
  url: https://pi.example-tailnet.ts.net
  tokenFile: ~/.localharness/mirror-token
  host: laptop
# remote:                                # VS Code only: chat on that host instead of here
#   url: https://workstation.example-tailnet.ts.net
webHost:                                 # localharness-web, when this machine serves one
  port: 4317
  allowedHosts: [laptop.example-tailnet.ts.net]
  authTokenFile: ~/.localharness/web-token

profiles:
  local:
    model: &qwen
      apiBase: http://127.0.0.1:8080/v1
      model: qwen
    artifacts: &pages
      enabled: true
      hub:
        url: https://pi.example-tailnet.ts.net/api/published
        tokenFile: ~/.localharness/published-token
  local-browser:
    model: *qwen
    artifacts: *pages
    tools:
      browserPolicy: ask
      backgroundProcesses: true
    browser:
      enabled: true
      secretsFile: ~/.localharness/browser-secrets.env
```

**Machine sections**

| Section | Keys | Default | Override |
|---|---|---|---|
| `mirror` | `url`, `tokenFile` (together), `host`, `redact` | no copy · — · the host name · false | `--mirror-to`, `--mirror-token-file`, `--mirror-host`, `--mirror-redact`, `--no-mirror`; `localharness.mirror.*`; `LOCALHARNESS_MIRROR_*` |
| `remote` | `url` (an origin: no path, no credentials) | the local session | `localharness.remote.url` (VS Code only) |
| `webHost` | `host`, `port`, `allowedHosts`, `authTokenFile`, `resumeLast`, `notifications.{vapidKeyFile,vapidSubject,webhook}`, `mirror.{tokenFile,retentionDays,maxMb}`, `published.{tokenFile,baseUrl,directory,retentionDays,maxMb}` | as the [`localharness-web` options](#localharness-web) | the flag of the same name; `--allowed-host` replaces the list; `--no-auth` and `--resume` have no key |

A profile accepts the sections below.

**`model`**

| Key | Default | Meaning |
|---|---|---|
| `apiBase` | `http://127.0.0.1:8080/v1` | OpenAI-compatible endpoint |
| `model` | — | Model name sent in requests |
| `provider` | OpenAI-compatible | `anthropic` for the Messages API (workers and consultants) |
| `apiKeyEnv` | — | Variable holding the key; `apiKey` inline is accepted but discouraged |
| `maxOutputTokens` | 8192 | Output cap per generation |
| `contextSize` | from `/props` | Declared window; the smaller of declared and reported wins |
| `temperature`, `topK`, `topP`, `repeatPenalty`, `repeatLastN`, `dryMultiplier` | server's | Sampling |
| `reasoningEffort`, `preserveThinking`, `chatTemplateKwargs` | — | Reasoning and template options |
| `supportsImages` | from `/props` | Override the vision probe |
| `requireListedModel` | false | Refuse to work unless `/models` lists `model` |
| `unreachableHint` | — | Text added when the endpoint does not answer |

**`tools`**

| Key | Default | Values |
|---|---|---|
| `fileWritesPolicy` | `ask` | `ask` · `allow` · `deny` |
| `terminalPolicy` | `ask` | `ask` · `allow` · `deny` |
| `destructiveCommands` | `ask` | `rm -r` of a directory no build recreates, `xargs rm`, removal outside the workspace, `git reset --hard`, `git clean -f`, `find -delete`, `dd of=`, `truncate`, `mkfs`…: confirmed even when the terminal is allowed (`allow` · `deny`) |
| `destructiveCommandPatterns` | none | more command text treated as destructive (`kubectl delete`) |
| `mcpPolicy` | `ask` | `ask` · `allow` · `deny` |
| `mcpReadOnlyPolicy` | follows `mcpPolicy` | MCP tools whose server declares `readOnlyHint`; VS Code's Allow sets it to `allow` |
| `delegationPolicy` | `ask` | `consult_expert` and `delegate_task` |
| `webPolicy` | `allow` | `web_search` and `web_fetch` |
| `browserPolicy` | `ask` | the browser tools; `ask` confirms `browser_open` and `browser_upload` only |
| `sensitiveFiles` | `allow` | credential and key files |
| `sshPolicy` | `blocked` | `blocked` · `allow` |
| `shell` | `auto` | `auto` (PowerShell on Windows) · `powershell` · `cmd` · `sh` · `bash` |
| `backgroundProcesses` | false | register the long-running process tools |
| `extendedCodeIntelligence` | false | the full LSP tool suite instead of the core navigation and editing tools |
| `commandTimeouts` | 60 s default, 600 s max | `defaultMs`, `maxMs`, `commands` (per-command overrides) |

**`agent`**

| Key | Default | Meaning |
|---|---|---|
| `stopAfterRepeatedFailure` | 6 | Stop after the same failure repeats |
| `maxIdenticalCalls` | 20 | Identical calls allowed in a turn |
| `maxToolCallsPerGeneration` | 16 | Calls admitted from one generation |
| `toolResultContextShare` | 0.2 | Share of the window one tool result may take (max 0.5) |
| `textLoopGuard`, `degenerateOutputRetries`, `providerRetries` | true, 1, 1 | Guards against loops, degenerate output and dropped streams |
| `reanchorPolicy` | false | Repeat the policy reminder for models with an aggressive sliding window |
| `contextHandoff` | off | `enabled`, `triggerRatio` (0.8; 0.25 to <0.95), `style` (`handoff` · `compact`), `keepRecentRatio`, `restoreRatio`: a fresh context with a note whenever the window fills, with no limit on how many |
| `contextEpoch` | off | Provider-only reasoning-history epochs: `triggerRatio` (0.9 to <0.95), `minimumReclaimBytes`, `minimumGeneration`, `minimumGenerationGap`; the transcript is never rewritten |
| `selfCorrection` | on | `enabled`, `settleMs` (500), `maxAttempts` (2, max 10), `maxDiagnostics` (20, max 100): LSP check after each change |
| `turnCost` | warn 150,000 | `warnTokens`, `stopTokens` (0 = no stop) |
| `toolRouting` | off | `enabled`, `include`, `groups`: narrows the tool schema the provider sees; the host keeps the full catalogue |
| `observationProjection` | off | `enabled`, `tools`: per-tool byte budgets for the first rendering of heavy results; the transcript keeps them whole |
| `stagnation` | off | `maxFailedCalls`, `maxFailedCallsSinceMutation`, `maxSterileGenerations`: stop ceilings, no default |
| `progressNudge` | off | `afterReadOnlyCalls`, `maxNudges` (max 3): a reminder to deliver after many read-only calls |

**Other sections**

| Section | Keys | Default |
|---|---|---|
| `editing` | `maxReadFileChars`, `malformedToolCallRetries` | 65,536 · 1 |
| `web` | `fetch.maxBytes`, `fetch.timeoutMs`, `fetch.maxRedirects`, `allowPrivateNetwork` | 2 MiB · 15 s · 3 · false |
| `transcripts` | `maxTotalBytes`, `reasoning`, `reasoningMaxBytes` | 256 MiB per history directory · false · 256 KiB per generation |
| `storage` | `recording`, `encryption`, `keyEnv`, `consolidate` (`enabled`, `endpoint`, `tokenFile`, `when`, `redact`, `deleteAfterAck`, `keepDays`, `timeoutMs`) | `on` · `off` · — · absent = off (`session-end`, true, false, 14, 30 s) |
| `memory` | `enabled`, `path`, `maxIndexChars`, `codeIndex`, `embeddings.{apiBase,model,apiKeyEnv,timeoutMs}` | absent = off · 4000 · false · 15 s |
| `history` | `enabled`, `share`, `endpoint`, `tokenEnv`/`tokenFile`, `category`, `inject`, `injectCount`, `injectMaxChars`, `cloud`, `timeoutMs`, `writeOnClose`, `writeOnCompact` | absent = off · false · — · — · — · false · 5 · 1500 · from the endpoint · 4 s (writes 20 s) · true · true |
| `mcp.servers.<name>` | `command`, `args`, `env`, `shell`, `timeoutMs` | — |
| `lsp.servers.<name>` | the same plus `extensions`; check them with `localharness --lsp-doctor` | — |
| `transcription` | `apiBase`, `language`, `timeoutMs`, `maxSeconds` | absent = no microphone · 60 s · 120 s |
| `speech` | `apiBase`, `voice`, `timeoutMs`, `maxChars`, `autoplay` | absent = device voices · 20 s · 1500 · `voice` |
| `images` | `apiBase`, `timeoutMs` | absent = no image mode · 180 s |
| `consult` | `command` \| `profile` \| `editor`, `session`, `model`, `maxCalls`, `timeoutMs`, `maxDiffChars`; or `mode: abstract` with `apiKeyEnv`, `model`, `retention`, `baseUrl`, `maxTokens`, `maxCalls`, `timeoutMs` | absent = no consultant · 3 · 10 min · 30,000 (abstract: claude-opus-5-5, no diff, 16,000 tokens) |
| `privacy` | `dataClass` (`public` \| `internal` \| `client`), `blockedTerms`, `allowedTerms`, `onFinding` (`block` \| `mask`), `clientRoots` | absent = `internal`, `mask` (`client`: `block`) · no roots |
| `delegate` | `profiles`, `maxCalls`, `maxGenerations`, `timeoutMs`, `allowWrites` | absent = no workers · 4 · 24 · 20 min · false |
| `artifacts` | `enabled`, `directory`, `serverHost`, `serverPort`, `hub` (`url`, `tokenFile`, `publicBaseUrl`) | absent = off · `~/.localharness/artifacts` · 127.0.0.1 · 8087 · no hub |
| `browser` | `enabled`, `executable`, `headless`, `allowedOrigins`, `secretsFile`, `allowLiteralPasswords`, `ignoreHttpsErrors`, `outputDir`, `snapshotMaxChars`, `settleMs`, `settleMaxMs`, `idleCloseMs`, `extraInteractive` | absent = off · found per platform · true · loopback · — · false · false · `artifacts/browser` · 6,000 · 300 ms · 3 s · 10 min · none |
| `systemMessage` | text | the built-in prompt |

## Installing from a release

No binary release has been published yet: until the first `v0.1.0` exists,
the installers below stop with "No LocalHarness release has been published
yet" and print the source commands of the [quick start](#quick-start).

When a release exists, the recommended Windows command installs all three
surfaces in one pass: the standalone CLI, the VS Code extension and the Desktop
app. It needs neither Node.js nor a cloned repository, installs only for the
current user, downloads the ready-made release files and verifies every SHA-256
before running or copying them.

Windows x64 (PowerShell):

```powershell
$installer = Join-Path $env:TEMP "install-localharness.ps1"
Invoke-WebRequest https://github.com/carumine/localharness/releases/latest/download/install-localharness.ps1 -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -All
```

Close LocalHarness Desktop first if upgrading. When the command finishes, open a
new terminal and restart VS Code. The applications are then available as
`localharness`, the LocalHarness icon in VS Code's Activity Bar, and **LocalHarness** in
the Windows Start menu. Re-running the same command upgrades all three.

On Linux x64 the all-in-one command installs the CLI and VS Code extension; the
Desktop package is currently Windows-only:

```bash
curl -fL https://github.com/carumine/localharness/releases/latest/download/install-localharness.sh -o /tmp/install-localharness.sh
sh /tmp/install-localharness.sh --all
```

The same scripts are in this repository as `scripts/install-release.ps1` and
`scripts/install-release.sh`. Before downloading anything they ask the GitHub
API whether the requested release exists, and stop with the source-install
commands of the quick start when it does not.

Use `-WithVsCode` or `-WithDesktop` instead of `-All` on Windows when only one
additional surface is wanted. Running the Windows script without those flags,
or the Linux script without `--all`, installs only the CLI. `-DryRun` /
`--dry-run` resolves the release assets and prints the plan without installing.

You can read the installer before running it, or download
`localharness-windows-x64.zip` / `localharness-linux-x64.tar.gz` by hand and compare
it against `SHA256SUMS` on the same release page. No administrative
privileges are required. The installer:

- on Windows copies LocalHarness into `%LOCALAPPDATA%\Programs\LocalHarness` and
  updates the user `PATH`, installs Desktop separately under
  `%LOCALAPPDATA%\Programs\LocalHarness Desktop`, and installs the verified VSIX
  through the VS Code CLI;
- on Linux copies LocalHarness into `~/.local/share/localharness`, creates
  `~/.local/bin/localharness` and configures `PATH` for Bash, Zsh or the current
  POSIX shell.

Every requested surface is checked after installation; a missing executable or
extension makes the command fail and says which surface was not installed.

---

## How it is verified

No gate can pass without having run. A tool that cannot find the artifact it
needs exits with code 2 and reports "not verified", which is not a success.

| Gate | What it proves |
|---|---|
| `npm test` | the full suite (unit, integration and host contracts) |
| `test:contract` | the same scenarios on CLI, Web and VS Code; desktop embeds Web |
| `test:parity` | the RunEventV1 files the hosts actually emitted, compared |
| `test:kat` | 16 declared cases, three repetitions each: 13 executable here, 3 declared non-executable, identical canonical form |
| `smoke:durability` | SIGINT, SIGTERM and a hard kill against real child processes |
| `smoke:cli` | the standalone binary, copied outside the repository |
| `test:e2e-vscode` | the VSIX installed in a real Extension Host |
| `check-process-seam` | no module spawns a process outside the seam |

The CI runs `npm test`, `test:contract`, `test:parity` and
`check-process-seam` (with lint, build and the documentation, API, surface and
audit checks) on Linux with Node 22 and 24; the others need a packaged binary,
a display or real signals and are run by hand before a release.

Every gate is re-run with the command that names it: the numbers above are
those of the last execution on 0.1.0, not a permanent claim.

---

## Core guarantees

- multi-file patches are transactional and recoverable after a kill;
- tools verify the resulting state before declaring success;
- network, MCP, terminal and writes go through explicit policies;
- output is bounded and paths are confined to the real workspace;
- switching profile rewrites and summarises nothing: the conversation
  continues on the new endpoint, replayed from the transcript.

## Data and privacy

This is software you run yourself, not a hosted service. There are no accounts,
no telemetry, no analytics, no advertising and no automatic crash reporting. The
maintainer receives nothing — no prompts, no source code, no chat history, no
tool output, no credentials — merely because you install or run LocalHarness.

Everything it records stays on your machine, under `~/.localharness/`: chat
transcripts, RunEventV1 audit files, configuration and profiles. These may
contain prompts, code, tool output, paths and images. Delete the directory and
the history is gone.

By default these files are plain text. A profile with `storage.encryption:
required` keeps chats, run files, the memory and the code index encrypted at
rest, and `storage.recording` decides whether a chat is written at all; see
[Recording and encryption at rest](#recording-and-encryption-at-rest). A
profile with `storage.consolidate` also sends each finished chat to a memory
service you name and run; see
[Handing chats to a memory service](#handing-chats-to-a-memory-service).

Recordings are not stored. Audio captured by the composer's microphone is
converted in the page, forwarded through the host to the transcription service
the profile names, and dropped; no surface writes it to disk, not even to a
temporary file. What is kept is the transcript, once you send it, in the same
transcript file as anything else you type. Spoken answers are the same: the
text is sent through the host to the speech service the profile names, and the
audio it returns is played from memory and dropped.

Pictures made in image mode ARE stored, because they are the thing you asked
for: the request (its words and the pictures attached to it) goes through the
host to the image service the profile names, and the result is written under
`~/.localharness/web-chat/images/` and named in the transcript.

Data does leave the device when *you* configure something that sends it: a
remote model endpoint, a consultant (`consult:`) on a hosted provider, an MCP server, a transcription,
speech or image service on another machine, or a non-loopback web listener. It also
leaves when the model searches or fetches the web, which it may do without
asking: the query goes to the search engine named in the result
(DuckDuckGo or Brave Search), the request to the site being read. Those transfers are yours to choose and are governed by whatever terms
the receiving service sets — check them before pointing a profile at a hosted
model.

Phone notifications are off until a page enables them. Then each notice goes to
that browser's push service (Apple, Google or Mozilla) encrypted end to end:
the service relays bytes it cannot read and sees only delivery metadata — when,
how large, which subscription, and the host's public VAPID key. The notice
itself names an event and the profile, never chat content. The VAPID key pair,
the subscriptions and the id of the last active chat are local files under
`~/.localharness/`. `--notify-webhook` sends the same minimal text to the URL
you give it, and nowhere else.

## Responsible use and the EU AI Act

LocalHarness is a free, non-commercial personal project released under the MIT
license. It is a client for models you install and choose yourself: it ships no
model, trains none and hosts nothing. It is not designed, offered or tested for
any of the high-risk uses listed in Annex III of the EU AI Act (Regulation (EU)
2024/1689, as amended by Regulation (EU) 2026/1744), nor for any practice that
Article 5 prohibits.

Two design choices follow the transparency rules of Article 50:

- **You always know you are talking to a model.** Every surface is a chat with
  a model, named in the status line with its profile.
- **Pictures made in image mode carry a declaration.** The web host writes into
  the PNG an XMP packet with the IPTC `DigitalSourceType`
  (`trainedAlgorithmicMedia` for a new picture,
  `compositeWithTrainedAlgorithmicMedia` for an edit of a picture you
  attached), a `Comment` text chunk reading `AI-generated image` and
  `Software: LocalHarness`; the conversation shows an *AI-generated* label
  beside it. A picture that cannot be marked is refused, not stored, and an
  edit started only from pictures that already carry the mark stays
  `trainedAlgorithmicMedia`: redrawing pixels that were already synthetic does
  not make a composite. This is unsigned metadata, not a watermark or a C2PA
  credential: re-encoding, a screenshot or a metadata stripper removes it, and
  it is not by itself the robust marking Article 50(2) asks of providers of
  generative systems.

What you do with the output is yours. If you use LocalHarness in a professional
capacity, you are the deployer: a picture or audio clip that resembles real
people, objects, places or events and could pass for authentic (a deep fake),
and AI-written text published to inform the public on matters of public
interest without human editorial review, must be visibly labelled where you
publish them (Article 50(4)); metadata in the file is not that label. Labelling
is good practice for personal use too. If you build LocalHarness into a product
or service you offer to others, the provider's duties under the Act are yours.
This section describes the project's design; it is not legal advice and not a
statement of compliance.

## Documentation

- [Features](FEATURES.md) — every feature in one page, surface by surface, with where each one is explained
- [Architecture](ARCHITECTURE.md) — who owns what, which boundary is never crossed, and where to start contributing
- [Security and threat model](SECURITY.md) — assets, trust boundaries, declared residual risks and the reporting channel
- [Contributing](CONTRIBUTING.md) — setup, the gates to run and design expectations
- [Code of Conduct](CODE_OF_CONDUCT.md) — the behaviour expected of everyone taking part, and how concerns are reported
- [Error codes](packages/protocol/ERROR-CODES.md) and [turn states](packages/core/TURN-STATE.md) — tables generated from the code and verified by a gate

Local documentation links and workspace versions are verified by
`npm run check-docs`.

## How it is built

LocalHarness is designed and directed by me, and developed with AI coding
agents: I set the architecture, the guarantees and the acceptance criteria,
agents write most of the code, and every change goes through the test suite,
the contract checks and independent reviews before it reaches `main`. It is a
personal project published because it may be useful to someone else: there is
no company behind it, no roadmap and no support channel. Fork it if you need it
to go somewhere I am not taking it — the MIT license is there for that.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Security reports follow [SECURITY.md](SECURITY.md).
