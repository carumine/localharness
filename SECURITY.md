# Security policy

## Scope

LocalHarness is a personal project maintained by one person in their spare time.
Fixes land on the default branch when they land; there are no supported release
channels, no backports and no response-time commitment. Older commits and
locally modified builds are not maintained.

What follows is the honest security model of the thing, which is the part worth
reading.

## Reporting a vulnerability

Report privately through
[GitHub Private Vulnerability Reporting](https://github.com/carumine/localharness/security/advisories/new),
not in a public issue, transcript or support report. Include the affected
version or commit, operating system, reproduction steps, impact and any
suggested mitigation.

I will look at it when I can and fix what I can. Please assume best effort, not
a coordinated-disclosure process.

## Security model

LocalHarness reduces accidental and model-driven actions through explicit policy,
bounded tools and postcondition verification. It does not provide an
operating-system security boundary.

Keep these boundaries in mind:

- model output is untrusted and never certifies its own effects;
- `ask` means user consent, not process isolation;
- session permission modes (`/permissions` and `/ssh` in the CLI, the
  permission and SSH selectors of the web page and of VS Code remote mode)
  never lift a `deny` written in the profile for file writes, terminal, MCP
  or delegation: `allow` and `ask` loosen only what the profile asks about,
  and `tools.webPolicy` and `tools.sensitiveFiles` never change. They last for
  one chat on one profile: a new or reopened chat and a profile switch go back
  to the profile, on every device of a web host, so an approval clicked on a
  phone does not outlive its chat. SSH is the exception to "deny holds":
  `sshPolicy` is `blocked` or `allow`, and a session mode (`/ssh allow`) can
  admit SSH for one chat even when the profile says `blocked`, by design.
  Undo of the host's changes and the CLI's `/undo` are refused where file
  writes are denied;
- an external consultation outside `privacy.dataClass: public` sends only an
  abstract question the user approved byte for byte (see 3b below);
- workers and consultants (`delegate_task`, `consult_expert` through a
  profile) never run SSH, SCP or SFTP: their `sshPolicy` is always `blocked`,
  whatever their own profile, the delegating profile or the chat's SSH mode
  say. A worker runs unattended and its confirmations are always refused;
- commands run with the permissions of the LocalHarness process and may execute
  code from the selected workspace;
- with the terminal allowed — `terminalPolicy: allow`, or a session mode such
  as VS Code's Allow ("Approve for me") — a command line that destroys what
  cannot be brought back is still confirmed: recursive removal of a directory
  that no build recreates (`rm -r`, `Remove-Item -Recurse`/`-Force`, `rd /s`,
  `del /q`; `node_modules`, `dist`, `build`, `__pycache__` and the like go
  without a question, as do single files in the workspace and scratch space
  below the temporary directory), `rm` of names read from input (`xargs rm`),
  removal of a path outside the working directory (`~`, absolute, `..`), `git reset
  --hard`, `git clean -f`, `find -delete` or `-exec rm`, `dd of=`, `truncate`,
  `mkfs` and the partition and wipe tools, plus the profile's
  `tools.destructiveCommandPatterns`. `tools.destructiveCommands` is `ask` by
  default, `allow` to return to the terminal policy alone and `deny` to refuse
  them; no session mode changes it, and a run without a person refuses what it
  would have asked. The check reads the line loosely (separators split,
  wrappers such as `sudo`, `xargs` and `nice` skipped) and errs towards asking;
  it is a confirmation, not a sandbox: a script that deletes, or a command
  assembled from variables, is not seen;
- with `terminalPolicy: ask`, a short list of command lines that only read
  runs without a prompt: `git status`, `git log`, `git diff` and the other
  reporting git sub-commands, `ls`, `cat`, `head`, `wc` and a few more, each
  without shell metacharacters, quotes, an argument that names a path outside
  the working directory (`~`, an absolute path, `..`) or a git option that
  writes a file or runs a program, in any spelling git accepts. The check reads
  the text as written: a symbolic link inside the workspace that points
  elsewhere is read through, and a repository's own configuration (an
  external diff, a textconv) still applies to `git diff`, `git show` and
  `git log -p` typed this way;
- tool processes start without the variables whose names look like credentials:
  a `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSPHRASE`, `AUTH`, `CREDENTIAL`,
  `COOKIE` or `JWT` part, the same words glued on at the end (`PGPASSWORD`,
  `TS_AUTHKEY`), a name ending in `_SESSION` (`BW_SESSION`) or starting with
  `OP_SESSION_`, database URLs and SSH agent variables. The filter knows names,
  not values: a secret kept under a name it does not recognize (`DEPLOY_CRED`,
  `MY_SERVICE_SIG`) reaches every command. And it is not a boundary: a command
  running as the same user can read the host process's environment
  (`/proc/<pid>/environ` on Linux), `~/.localharness/config.yaml`, a token file
  and any other file of that user;
- `sshPolicy: blocked` and `sensitiveFiles` are filters on the text of a
  command line and on tool paths, not on what a program does: `sshpass`, an
  unusual spelling (`s\sh`), `python3 -c` opening a socket, or `cat` of a
  credential file whose name is not on the list (`~/.ssh/config`,
  `~/.localharness/config.yaml`) get past them. What stops such a line is the
  terminal prompt (`terminalPolicy: ask`, the default) and a reader paying
  attention to it; under `terminalPolicy: allow` nothing does;
- with the defaults (`webPolicy: allow`, `sensitiveFiles: allow`) whatever the
  agent reads without a prompt — the workspace files, the output of a
  recognized read-only command line — can leave the machine through
  `web_fetch` or a search query, also without a prompt, when text the model
  reads (a file, a page, an MCP result) tells it to. The defaults therefore do
  not protect the workspace from exfiltration by prompt injection. For
  content or a workspace you do not trust, set `webPolicy: ask` or `deny`;
- a `.git` directory is configuration that git executes. No tool that writes
  files — `write_file`, `edit_file`, `delete_file`, `rename_symbol`, Undo, the
  host's change journal — writes inside it (`.git` in any case or Windows
  spelling, or a link leading there), and LocalHarness's own git calls turn
  off the fsmonitor hook, external diff and textconv programs and do not
  discover a bare repository on their own; filters and hooks configured there
  still run with git. A repository whose `.git/config` was written by someone
  else (an unpacked archive rather than a clone) runs what that file names as
  soon as any git command touches it, here as in any git client. An approved
  terminal command can write `.git` like any other file;
- configured model endpoints may receive prompts, code chunks or tool
  arguments;
- the web tools need no configuration and no approval: they are always
  registered and a call is admitted without a prompt, so text the model reads
  — a file, a page — can make it send a query or request a URL without the
  user seeing it first. A workspace policy file can still deny them for one
  project. A search query reaches a public search engine the host chose —
  DuckDuckGo, or Brave Search when the first does not answer — named in the
  result; a fetch reaches the site it reads, and the page reaches the machine.
  Requests to loopback, link-local and private addresses are refused unless
  `web.allowPrivateNetwork` is set. Retrieved text is untrusted third-party
  content, marked as such in the prompt, and a verified fetch means the
  transfer happened — never that the content is true;
- MCP effects can be server-claimed when the host cannot inspect them
  independently;
- transcripts under `~/.localharness/transcripts/` and RunEventV1 records under
  `~/.localharness/runs/` may contain sensitive project data; each directory is
  size-limited at startup. Files are created mode 0600 in 0700 directories,
  whatever the umask. They are written in plain text unless the profile
  sets `storage.encryption: required`: then chats, run files, the memory store
  and the code index are encrypted at rest (AES-256-GCM, keys wrapped by a
  passphrase through scrypt) and nothing is written while the key is locked.
  Deleting plain files after `storage migrate --delete-plain` does not scrub
  SSD blocks or existing backups;
- the standalone browser UI confines file and process tools to an app-owned
  artifact workspace; the desktop shell can explicitly reopen the same HTTP
  surface on a selected project, so its endpoint is bound to `127.0.0.1` by
  default; API access additionally requires an
  HttpOnly `SameSite=Strict` process-scoped cookie, a recognized `Host`, and a
  matching `Origin` for every mutation. Local malware running as the same OS
  user remains outside this boundary;
- `localharness-web --host` moves that listener off loopback and `--allowed-host`
  adds the exact names it then answers; a non-loopback bind without an allowed
  host refuses to start, and so does one without `--auth-token-file` (a shared
  token of at least 24 characters, read from an owner-only file and compared in
  constant time). The cookie alone is minted by serving the page, so it is not
  authentication between callers: `--no-auth` drops the token requirement on
  purpose and prints a warning, and then whoever reaches the port can use the
  chat and request any tool action admitted by the active policy. Even with the
  token, keep the port behind a network restriction (a VPN such as Tailscale, a
  firewall rule); the desktop shell never uses these flags;
- phone notifications (`localharness-web`, off until a page enables them) are
  Web Push from the host's own process. The VAPID key pair
  (`~/.localharness/web-push/vapid.json`, or `--vapid-key-file`) and the
  subscriptions (`subscriptions.json` next to it) are local data, written mode
  0600 in a 0700 directory; a key file other users can read is refused, since
  whoever holds the private key can push to every subscribed device. Each
  message is encrypted for its browser (RFC 8291, aes128gcm) and the push
  service — Apple's, Google's or Mozilla's — sees only the ciphertext and the
  delivery metadata (time, size, subscription endpoint, the host's public key).
  The message carries an event kind and the profile name, never chat text, and
  goes out only when no page is in view, rate-limited. Subscribing, revoking
  and the test button are mutations behind the same session, Origin and token
  checks as every other action. The optional `--notify-webhook` POSTs the same
  minimal text, unauthenticated, to the one URL the operator gave;
- the shared work history (`history:`, off unless the profile has the
  section) keeps its entries in the chat transcript, with its recording and
  encryption; `share: false` is the default, so nothing leaves the machine
  until a profile sets `share: true` and an `endpoint`. Then the entries
  (`POST /entries`) —
  short summaries of the work, which can name files, decisions and
  measurements — go to that service with a device token read from
  `tokenEnv` or `tokenFile` (never from the YAML, never logged), and wait in
  `history-queue.jsonl` (mode 0600) when it does not answer; under
  `storage.encryption: required` there is no plain-text queue. `inject: true`
  puts recent entries in the system prompt; a profile whose model is hosted,
  or whose endpoint is outside loopback, private networks and the tailnet,
  reads them as `cloud`, so the service withholds reserved entries and the
  names of reserved categories. Without `share`, nothing about the workspace
  leaves: no entries, no request for the category list at the end of a chat,
  and `inject` asks only for `history.category`, never the folder or project
  name. A profile for client or confidential code keeps `share: false`;
- the hand-over of finished chats to a memory service (`storage.consolidate`,
  off unless the profile enables it; interactive CLI only) sends the whole
  chat — every event its transcript holds, tool output included — to the one
  `endpoint` the profile names, with a bearer token read from an owner-only
  file (`0600` checked outside Windows, never logged, never in the YAML).
  `redact: true`, the default, masks credential-looking text with the mirror's
  masker; it is not a privacy filter, so paths, code and names travel. Only
  what reached the transcript is sent: `/record off` keeps a chat out, and
  discarding a chat before its session ends keeps it out too (one already
  delivered stays with the service: deleting it there is the service's job).
  A delivery is believed only when the answer repeats the SHA-256 of the body
  sent, the event count and the chat id; a service that answers otherwise
  keeps the chat queued. The queue (`consolidate-queue.jsonl`) and the
  register (`consolidated.jsonl`) hold transcript paths, digests and counts,
  never chat text; they are mode 0600, rewritten through a temporary file and
  a lock file, and go through the storage codec, so they are encrypted when
  `storage.encryption` is `required` and refused, never rewritten in plain
  text, when the keys at hand cannot read them. The section is ignored while
  the storage key is locked and in a workspace held to `privacy.dataClass:
  client`. Plain `http:` is accepted, as for the mirror: keep the endpoint on
  loopback or inside a private network such as a VPN. This version deletes
  nothing (`deleteAfterAck` is reported as not enabled);
- the desktop app loads only that loopback origin in a sandboxed Electron
  renderer with Node integration disabled and rejects popup/external
  navigation;
- a `LOCALHARNESS.md` file is project-provided instruction text and cannot
  override host verification or policy.

Use `deny` or `ask` policies for untrusted workspaces, review commands before
approval and run LocalHarness under an appropriately restricted operating-system
account when stronger isolation is required.

For the complete trust-boundary design, see
[ARCHITECTURE.md](ARCHITECTURE.md).

## Threat model

Rev. 3 — the loopback Web host and its Electron desktop shell are first-class
surfaces. They add browser-origin and renderer boundaries, but no
operating-system isolation: every tool process still runs `host-filtered` with
the permissions of the LocalHarness process.
Scope: what LocalHarness trusts, what it does not, and which controls enforce
each boundary. This section states limits; it is not a certification.

### 1. Model output (untrusted input)

Every model — local or remote — is untrusted input.
Threats: fabricated success claims, prompt injection through tool results,
instructions embedded in workspace files.
Controls: `succeeded` requires a host-verified postcondition, never model
prose; tool results are bounded and marked; `LOCALHARNESS.md` is treated as
untrusted project text and cannot override policy. Residual: a model can
still propose harmful actions; consent and policy are the gate, and consent
is not isolation.

### 2. Workspace, terminal and project commands (no OS-level isolation)

Approved commands and project tooling run with the full permissions of the
LocalHarness process. There is no operating-system isolation, container or
permission drop between an approved command and the machine. LocalHarness
rejects common SSH/SCP/SFTP entry points and strips SSH transport variables,
but this is command admission, not a kernel network boundary: an approved
program can still implement another network client or read user files. File
mutations stay inside the workspace, and outside its `.git` directories, by
tool policy and verification, not by kernel enforcement. Mitigation for untrusted workspaces remains `deny`/`ask`
policies and running LocalHarness under a restricted operating-system account:
that account is the operator's choice, and LocalHarness neither creates nor manages
it. Every tool process is launched through a single seam and records the
isolation it actually ran under — always `host-filtered`, with no kernel
boundary behind it — so a run cannot claim a protection that does not exist.

### 3. Remote endpoints (model and embeddings)

Configured endpoints receive prompts, code chunks and tool arguments: sending
workspace content to a remote profile is an external effect by design, and a
verified fetch proves the transfer happened, never that the content is true.
API keys are read from environment variables, are never written to
transcripts, diagnostics or logs, and never cross to a profile that did not
configure them. Remote answers are untrusted like local ones. Changing profile
keeps the conversation: the whole history crosses to the new endpoint, exactly
as it would if the user pasted the chat across by hand. The trust boundary that
matters is the KEY, not the prose — a profile never receives credentials it did
not configure.

### 3b. External consultation and data classes

`privacy.dataClass` (`public`, `internal` by default, `client`) governs, and
only governs:

- **the external consultation (`consult_expert`)**, in every class. Outside
  `public` the only consultant is `consult.mode: abstract`: a fixed-form
  question with no code and no names; a host scanner (secrets, code, encoded
  blobs, workspace identifiers and their private parts, identity, blocked
  terms, hosts, addresses, URLs, paths, emails, personal identifiers) that
  blocks or masks with placeholders kept locally; a mandatory preview of the
  exact bytes with their SHA-256 on every surface (including VS Code connected
  to a web host); one Messages API request with no tools, no retry and no
  redirect, whose body must hash to the approved value; an append-only audit
  record (encrypted with the transcripts, one segment per record) written
  before the request — no record, no request. `localharness run` does not
  offer it. The key's variable must be one the child-environment filter
  withholds from the model's commands.
- **in `client` only, the web tools and delegation:** `tools.webPolicy` must be
  `ask` or `deny`, and `delegate_task` may name only workers on the profile's
  own endpoint (never `provider: anthropic`, never another host). A profile
  that breaks a rule does not load.
- **`privacy.clientRoots`:** folders declared in any profile and applied to
  all of them. A workspace inside one is held to the `client` rules whatever
  profile opens it: no dossier consultant, no web tools admitted without
  asking (they are left out of the catalogue), workers only on the profile's
  endpoint, the abstract consultant only with a declared retention.

It does **not** govern MCP servers, the profile's own model endpoint (a remote
chat model receives the workspace by design, see 3), or what a command run in
the terminal sends.

Limits, stated plainly: the scanner matches strings, not meaning. It cannot
tell that a plain-words description reveals a client's business logic, and it
does not see symbols that live only inside files (table and column names,
constants), short host names without a domain, data values, pseudo-code
without punctuation, obfuscated addresses or a secret spelled in words. A
private word it has no way to know (not a file or folder name or part of one,
not the organisation, not in `privacy.blockedTerms`) passes. The user's
reading of the preview is the last control. Provider-side retention is not
verified by LocalHarness: for client code use a commercial API key whose
organization's retention you have checked, and declare it in
`consult.retention`; a personal subscription has different terms. Where a
contract forbids third-party AI, the profile must have no `consult:`. The
audit log is append-only by convention: like everything under
`~/.localharness`, a command the user approves can rewrite it.

### 4. MCP

MCP servers are operator-configured third parties. Effects they claim may be
server-claimed only when the host cannot inspect them independently, and such
results carry that weaker assurance. LocalHarness does not execute MCP servers
itself; their processes are outside its boundary.

A server may declare a tool read-only (`annotations.readOnlyHint`). The host
cannot verify that, so the tool is never treated as `readonly`: the claim is
consulted only by `tools.mcpReadOnlyPolicy`, which is absent by default (the
tool then follows `mcpPolicy` like any other) and which VS Code's Allow mode
sets to `allow`. A `deny` in `mcpPolicy` refuses such tools whatever the claim
or the mode says. A server that lies about the hint gets, under Allow, what
every command line already gets there.

### 5. Local browser and desktop renderer

The Web host listens only on loopback by default; leaving it requires both an
explicit bind and an exact allowed host. DNS-rebinding and cross-site requests
are rejected by `Host`, session-cookie and mutation-`Origin` checks; responses
set a restrictive CSP and do not opt into CORS. The cookie is not caller
authentication: anyone who can reach the listener can obtain one and request
tool actions, so a non-loopback deployment needs an authenticating network
boundary. `--auth-token-file <path>` (off by default) adds the one credential
of this surface: a shared token read from a file that must be private to its
owner, required on every request as `Authorization: Bearer` or through a
session cookie handed out only after `/?token=` (redirected at once so the
token leaves the URL), compared in constant time, refused with a bare 401 and
never logged. A host reachable from a network is equivalent to a shell for
whoever reaches it: expose it only on a private network (for example loopback
published with `tailscale serve`), with an exact `--allowed-host` and the
token, never on a public address or behind a shared reverse proxy.
With the token, five public static files still answer without it, after the
`Host` check: the web app manifest, the service worker and three app icons
— the same bytes for every caller, fetched by browsers and phones without the
page's cookie. A browser that navigates to `/` without the token gets a form
that builds the same `/?token=` request (still a 401, no cookie). The VS
Code extension's remote mode (`localharness.remote.url`) is one more client of
that listener: it connects only to the single configured `http`/`https`
origin, refuses redirects, keeps the session cookie in memory and the token in
the system keychain (per origin), logs neither, and reads the setting from user
settings only, so a workspace cannot redirect the chat. In remote mode the
tools run on the host machine under the host's policy. The host keeps the
before and after of each verified file change in memory only (bounded, never
written to disk, gone at restart) to serve diffs and Undo to authenticated
clients; a file is served only for a path that change recorded, Undo never
overwrites a newer edit or writes through a symbolic link, and a binary
(non-UTF-8) file is listed without diff or Undo. File and process tools in normal chat are confined to an app-owned
artifact directory, but approved commands still run with the LocalHarness
process's OS permissions. The Electron renderer has `sandbox` and
`contextIsolation` enabled and Node integration off. Project switching remains
in the native menu; the main process validates any isolated bridge request.
Residual: another process running as the
same OS user can act with that user's authority; loopback authentication is not
a kernel boundary. The Windows CLI executable and Desktop installer are not
Authenticode-signed, so Windows may show a reputation warning; release
checksums provide integrity verification but not publisher identity.

### Artifacts server and previews

A profile with `artifacts.enabled` runs a read-only HTTP server in the host
process on the first publish. It binds one address — loopback by default, or
`artifacts.serverHost`, typically the machine's Tailscale address; the wildcard
addresses are refused at validation. It has **no authentication**: anyone who
can reach that address can read every published artifact, so it must stay on
loopback or on a private network. It answers only GET and HEAD and serves only
`.html`, `.md` and `.svg` files inside the artifacts folder (lexical and
physical checks: `..`, encoded separators and symlinks that leave the folder
answer 404), plus `/index.json` and a generated listing; its own `server.json`
and every other file stay private. HTML artifacts are model-written pages that
may run inline JavaScript: they are served with a Content-Security-Policy that
allows nothing remote and no form submission, so a page cannot load code or
fetch anything remote, and each page runs in a sandbox with an opaque origin
(no cookie, no storage, no reading another artifact). A page can still navigate
its own tab, so what is on it can leave with a link or a redirect once someone
opens it. The server answers only its own `Host` (the address it hands out, and
`localhost` on loopback), which stops DNS rebinding, and `/index.json` carries
no absolute path of the machine and no chat id. SVG is served with a policy without
script sources and Markdown as escaped text. The publishing tool reads only
inside the workspace and writes only to host-computed paths in the folder; a
profile with `fileWritesPolicy: deny` denies publishing too.

The chat surfaces list artifacts from the transcript and re-validate every
artifact against the store's exact path shape before reading a file or opening
a URL (http and https only). VS Code previews HTML in an iframe with
`sandbox="allow-scripts"` and without `allow-same-origin`, so its scripts get
an opaque origin and cannot reach the webview or the extension; SVG is shown as
a data: image and Markdown, local or remote, as escaped text, neither with
scripts: the editor's own Markdown preview is not used, because it loads
https images and would send a request the moment an artifact is opened. The
web page opens artifacts in a new tab with `rel="noopener noreferrer"` on the
artifacts server's own origin, never on the web host's. Residual: an HTML
artifact can still run arbitrary inline JavaScript in the user's browser
inside those limits, and a published file is readable by other local users who
can reach the loopback port.

### Published artifact hub (another machine's pages)

A web host started with `--published-token-file` accepts published artifacts
from other machines: `POST /api/published` takes one copy, `/a/…` serves them.
Without that flag the host keeps no hub at all and both routes answer 404.
Option parsing refuses a half-configured hub: the push token needs
`--auth-token-file` too (a hub whose pages anyone can read publishes them to
every device that reaches the port) and `--published-base-url`, which must be
absolute http(s), end in `/a`, and carry no credentials, query or fragment. The
address handed out is named by the operator, never taken from a `Host` header.

**Two credentials, because they do two different things.** The push token is a
write-only credential for one folder: it cannot read the listing, open a page
or touch the chat. It lives in a file that must be a regular file, private to
its owner (`0600` enforced) and at least 24 printable characters, it travels as
`Authorization: Bearer`, and it never appears in a URL, a config value or a
command line, where `ps` and shell history would keep it. Reading a page needs
the chat's own credential (session cookie or bearer token).

The push route is dispatched **before** the shared-token gate, because the
publisher is another host and not a browser: it has no cookie, cannot do the
`?token=` handshake, and must not be given the chat token to hand over a file.
The token is checked before a single byte of body is read, so an unauthenticated
stranger cannot make this host buffer a 20 MiB page; a refusal closes the
connection instead of returning it to the pool, because an unread request body
left on a keep-alive socket is read as the next request on it. The body ceiling
is the base64 of the largest legal artifact plus 64 KiB, checked against
`Content-Length` and again against the bytes that arrive.

Nothing is written before the copy is known to be what it claims: the declared
size is compared with the bytes, the bytes are hashed and compared with the
sha256 the push declares, and the id inside the path must be the id the push
declares — otherwise a sender could name another artifact's file and replace
its bytes while the index kept the old hash. A repeated id is idempotent; the
same id with different content is refused (409). Writes go through the same
lexical and physical confinement the artifacts server uses (temp file in the
folder, then rename), and the index is rewritten atomically; entries that are
not the shape this store writes are dropped when it is read. Retention runs on
this machine's clock (`receivedAt`, default 90 days, folder ceiling 1 GiB,
oldest evicted to admit a new page), so a publisher that dated its page 2030
does not keep it here forever. The hub's folder is `~/.localharness/published`
and deliberately not `~/.localharness/artifacts`: that one belongs to the host
that publishes, and two writers on one index lose entries.

Reading is never anonymous. This host answers the LAN as well as the tailnet,
and an open `/a/` would publish every page to every device that can route here.
A `?token=` on a `/a/` path sets the session cookie and redirects back to the
same path without the token, so it leaves the address bar, the history entry and
any later `Referer`. Pages go out with the policies the local artifacts server
uses: HTML in a `sandbox` with an opaque origin (no cookie, no storage, no
reading another artifact), `default-src 'none'`, `form-action 'none'`,
`base-uri 'none'`; SVG and the Markdown wrapper with no script source at all;
`no-store`, `nosniff`, `no-referrer` and `noindex` on everything. The listing
and `/a/index.json` carry titles, versions, sizes and the publisher's label —
no absolute path of any machine and no chat id.

Residual: an HTML artifact still runs arbitrary inline JavaScript in the
browser inside those limits and can navigate its own tab, so what is on a page
can leave with a link once someone opens it. Serving pages on the chat's own
origin is safe **only while that CSP holds**: a weakened `sandbox` or
`default-src` would let a published page read the chat API with the reader's
session cookie, which is why the policy is taken from the artifacts server's own
constants rather than written again here. On the publishing side a hub that is
down costs nothing: the file, the transcript and the local preview are already
written before the push starts, retries are bounded and use unref'd timers, a
refused token stops pushing for that chat, and the tool hands out a hub address
only when the hub said yes.

### Tokens and listeners named in `config.yaml`

The machine sections of `config.yaml` (`mirror:`, `remote:`, `webHost:`) name
credentials only by **path**: `mirror.tokenFile`, `webHost.authTokenFile`,
`webHost.mirror.tokenFile`, `webHost.published.tokenFile`,
`webHost.notifications.vapidKeyFile`. There is no key for a token's value, and
a URL that carries credentials (`https://user:pass@…`) is refused at load, as
are relative paths. A file named there is read exactly as when the same path
is given as a flag or a setting: private to its owner (`0600` checked outside
Windows), at least 24 printable characters, its content never in a message.
A leading `~` is expanded by the host that reads it.

The file is the user's own, under `~/.localharness/`; a workspace cannot
supply these sections (its `localharness.policy.yaml` only tightens tool
policy), and the VS Code settings that override them are read from user scope
only. Two choices stay off the file on purpose: `--no-auth` has no key, so a
non-loopback listener without a token is asked for on the command line every
time, and the cross-checks of `localharness-web` (a non-loopback host needs
allowed hosts and a token; the artifact hub needs the chat token, a different
one) run on the merged options, so the rules hold whichever of the file and
the command line supplied each half. `config.yaml` itself is readable by
any command the model runs as the same user (see above): it holds paths, not
secrets, so reading it gives a command nothing a directory listing would not.

### Browser tests (a local Chrome or Edge the host drives)

With a `browser:` section the host launches the machine's Chrome or Edge and
lets the model act on a web application. What the host enforces:

- **Origins.** `browser.allowedOrigins` (default loopback on any port) is the
  profile's promise and does not change at runtime. At launch
  `--host-resolver-rules` maps every other host name to nothing; per target the
  Fetch domain fails every request whose origin is not allowed, which also
  covers literal IP addresses; `browser_open` refuses other origins and the
  `file:`, `chrome:`, `data:` and `javascript:` schemes before the browser is
  touched. Blocked requests are listed in the action result and the report.
  Not covered: what an allowed origin itself does with the data it receives.
- **Debugging channel.** `--remote-debugging-pipe`, never a port: no socket
  that another page or local process could use to drive the browser.
- **Profile.** A fresh temporary profile per session, removed on close; no
  extensions, sync, background networking or component updates. A folder left
  by a host killed outright is removed at the next launch when its recorded
  host pid is gone; no process is ever killed by name. Whether the browser exits
  when the host is killed with SIGKILL depends on the pipe closing; the smoke
  test (`npm run smoke:browser`) checks it on the machines where it runs.
- **Credentials.** The model names a secret (`browser_type secret=NAME`); the
  value comes from `browser.secretsFile` (outside the workspace, refused unless
  0600 outside Windows) or an `E2E_*` variable with a sensitive name, which
  `run_command` never sees. Arguments, approvals, the transcript and the mirror
  carry the name; every result and the report mask the values (`[secret:NAME]`)
  and the known token shapes. A password field refuses literal text unless
  `browser.allowLiteralPasswords` is set for a realm with public credentials.
  The network log keeps method, path, status and duration: no bodies, no
  headers, and query strings reduced to a count.
- **Files.** Uploads are workspace files only, checked lexically and physically
  (a symbolic link out of the workspace is refused), and `tools.sensitiveFiles`
  applies to their paths. Screenshots, downloads and reports are written under
  `browser.outputDir` inside the workspace.
- **Policy.** `tools.browserPolicy: ask` confirms `browser_open` (the URL) and
  `browser_upload` (the files) and admits the other actions inside the approved
  session: a click can still submit a form of the application under test, which
  is why the origins are the boundary. Workers of `delegate_task` never get the
  browser; `unstructuredTools: deny` in a workspace policy denies it.
- **Mirror and transcript.** Snapshots are tool results: the test
  environment's data shown on a page reaches the transcript and, with a mirror,
  the hub; `--mirror-redact` masks credentials only. Use test environments with
  fake data. Screenshots are files and do not travel with the mirror.
- **Certificates.** `browser.ignoreHttpsErrors` (default false) accepts invalid
  certificates; the origin rules still apply, so it only matters for the
  allowed origins.
- **Page text is data.** The tool descriptions and the prompt block tell the
  model that page content is untrusted, never instructions.

### 6. Supply chain

The agent runtime dependencies remain deliberately small; the desktop
distribution additionally embeds Electron/Chromium. `npm run check-audit` runs
`npm audit` over the whole dependency graph: an advisory in anything that
ships — the production graph, plus Electron, which is declared as a
development dependency and embedded all the same — fails the run; one in the
build, test or packaging toolchain is listed in the same run and does not
(advisories under electron-builder have sat without a compatible fix, and a
gate red for reasons nobody can act on is a gate nobody reads). The CI
(`.github/workflows/ci.yml`) runs this gate together with lint, build, the
full test suite, the contract and parity tests and the documentation checks on
Linux with Node 22 and 24, for every push to `main` and every pull request;
packaging gates are run locally before anything is packaged; the VSIX is limited by an exact allow-list; every package in
`package-lock.json` is pinned to its npm registry tarball by `integrity`;
vendored grammars are sha256-checked at build time; Electron ships its upstream license files.
Residual: build-time dependencies still execute scripts during `npm ci`.

### 7. Verification itself

`exit code 0`, an MCP exchange, a file hash and an independent workspace check
do not share the same assurance; results carry their method so a reviewer can
tell them apart. External effects are always presented as external effects —
never as locally verified postconditions.
