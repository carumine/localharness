# LocalHarness Web

Browser UI for the same LocalHarness orchestrator used by the CLI and the VS Code
extension. It streams model output and transcript events, supports image and
plain-text document attachments, profile switching, Stop, session permission
presets, and inline approval cards. Documents work with text-only models and
are bounded before they enter the model context.
Assistant rows are visibly marked `AI`, carry machine-readable role attributes
in the DOM, and may be wrong.

Answers render as Markdown with syntax-coloured, copyable code blocks, built
element by element from a parse (no `innerHTML`). The page speaks Italian or
English after the browser, has dark and light themes, and can read answers
aloud with the profile's speech service or, without one, an on-device voice.
Photos are checked against a fresh probe of the endpoint, so a vision model
started after the page opened is used straight away. Where the profile declares
an image service, the composer has an image mode that sends a description — and
any attached pictures — to that service instead of to the chat model, and shows
the picture that comes back.

From the repository root:

```powershell
npm run web -- --profile local
```

The browser never attaches its launch directory. Normal chat instead uses
`~/.localharness/web-chat` as a private, confined artifact workspace. File
creation, one-shot script execution and web search/fetch use the active
profile's policies; MCP and LSP project services stay disabled. Files created
by verified tools appear as authenticated, bounded download links. The browser
carries no workspace picker; project selection belongs to the desktop app.

The sidebar lists earlier chats. A chat is its JSONL transcript under
`~/.localharness/transcripts/`, so the list is the audit log rather than a separate
index. **＋ New** closes the current chat and opens an empty one — refused
during a turn, so a running generation is never abandoned unrecorded — and
selecting an earlier chat reopens it as the active conversation: the model
context is rebuilt from its events and new turns keep appending to the same
transcript. The list is filtered by the storage root's basename, so this
surface sees only its own chats.

The shared transcript and RunEventV1 directories each have a default 256 MiB
cap applied at startup; the newest three files in each always survive. See the
repository README, section "Data and privacy", for stored content, deletion and
external data flows.

Then open the printed `http://127.0.0.1:4317` URL. Use `--port 0` to select an
available ephemeral port.

`localharness-web --help` lists every option with its default, the
environment it reads and a complete start behind `tailscale serve`; the same
table is in the repository README under
[localharness-web](../../README.md#localharness-web). In the chat, `/help`
lists the commands and `/help <command>` explains one; the session permission
modes keep a `deny` written in the profile and go back to the profile with a
new or reopened chat and a profile switch.

By default the HTTP server binds to loopback and accepts only loopback `Host`
headers. A deliberate `--host <address>` plus one or more exact
`--allowed-host <name[:port]>` values can expose it to another machine or a
reverse proxy; a non-loopback bind without an allowed host refuses to start.
`--auth-token-file <path>` (the file must be mode 0600) adds a shared token
required on every request, as `Authorization: Bearer <token>` or through the
session cookie a browser receives after opening `/?token=<token>` once. A
non-loopback bind without it refuses to start; `--no-auth` overrides that on
purpose, with a startup warning, and then anyone who can reach the port can
obtain a session cookie and use any tools admitted by the profile. Keep a
network boundary (a VPN, a firewall rule) in front of it in any case. See
[Remote host](../../README.md#remote-host) for the Tailscale setup and the VS
Code client.

As a service, `--resume <chat-id>` reopens one chat at startup (and refuses to
start if it is missing) and `--resume-last` reopens the chat that was active
last; pages can enable phone notifications (Web Push, plus an optional
`--notify-webhook`) that arrive when no page is in view and never carry chat
text. See [Run as a service](../../README.md#run-as-a-service) and
[Phone notifications](../../README.md#phone-notifications).

Every deployment gives the opened browser an HttpOnly `SameSite=Strict`
session cookie, checks `Host` and mutation `Origin`, exposes no CORS access and
serves a restrictive Content Security Policy. Closing the process flushes the
chat transcript from LocalHarness's private application storage.

## Layout

Entry points stay at the top of `src/`, so `dist/main.js`, `dist/index.js` and
the page bundle `dist/client.js` keep their paths; everything else lives in the
folder of the side that runs it.

| Folder | Runs in | Holds |
|---|---|---|
| `src/` | — | `main.ts` (the `localharness-web` binary), `index.ts` (what the desktop app imports), `options.ts` |
| `src/host/` | Node | the HTTP adapter (`server.ts`), the session (`session.ts`), approval bridge and presentation, the startup chat (`startupChat.ts`) and the app icons |
| `src/notify/` | Node | phone notifications: Web Push encryption and VAPID (`webPush.ts`), keys and subscriptions (`pushStore.ts`), when to notify and the channels (`notifier.ts`) |
| `src/page/` | browser | `main.ts`, which wires the page and is bundled to `dist/client.js`; the markup and styles (`assets.ts`) and the strings (`i18n.ts`); the manifest, service worker and token form served as strings (`pwa.ts`) |
| `src/page/core/` | browser | element lookups, the state the page shares, preferences, the API helper, toasts and icons |
| `src/page/conversation/` | browser | the log: turns, tool cards, the context meter, the voice that reads answers, and the host's event stream |
| `src/page/chrome/` | browser | the top bar, the sidebar and its history, the settings and other dialogs, keyboard shortcuts |
| `src/page/composer/` | browser | the composer, attachments and image sizing, image mode, the microphone and its WAV encoder |
| `src/voice/` | both | speech-to-text and text-to-speech bridges, and `speakable.ts`, which the page and the host share |
| `src/images/` | Node | the bridge to the profile's image service: admission, the size asked for, the request and the picture that comes back |

`page/` never imports from `host/`: the page talks to the host only over HTTP
and the event stream. Answers are drawn by `@localharness/markdown`, the renderer the VS Code
webview shares. The page's tests run it in a real DOM (happy-dom, a dev
dependency): `tests/page/` loads the served markup, answers `fetch` as the host
would, and drives the modules — and the built bundle — as a browser does.
