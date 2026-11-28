# LocalHarness Desktop

Electron shell for the LocalHarness Web host. The desktop app starts the same
loopback-only server in-process, loads it in a sandboxed `BrowserWindow`, and
adds native workspace selection plus lifecycle handling.

Build the Windows installer:

```powershell
npm run package:desktop
```

To install CLI, VS Code and Desktop together from a clone, run `npm ci` followed
by `npm run install:all`. Once a release is published, end users can instead
use the verified release installer documented in the repository README; no
clone or Node.js is needed.

The NSIS installer is written to `release/desktop/LocalHarness-Setup-<version>-x64.exe`.
It creates Start Menu and desktop shortcuts and includes an uninstaller. The
installed app opens in a private artifact workspace and never asks for a folder
at startup. File creation, one-shot script execution and configured web tools
remain confined there and follow the active profile's approval policies; MCP
and LSP stay disabled until a real project is selected. Verified files receive
download links in the chat. **File → Open Workspace** attaches a folder
explicitly; **File → Normal Chat** returns to private storage after flushing
the current transcript and closing its tool runtimes. The last valid workspace
is remembered only as the next native folder picker's default.

The native **File** menu owns project switching, so the sidebar has no workspace
card and is shared unchanged with the browser surface. It lists chat history;
normal-chat transcripts and artifacts are stored under `desktop-chat` in the
app's user data. That basename is what the chat store filters by, and a bare
`chat` would also match the browser host's `web-chat` transcripts and list
conversations belonging to the other surface. In workspace mode the history is
that workspace's own chats.

Assistant rows are identified as AI-generated and may be wrong. Local storage,
the default 256 MiB per-directory history cap, remote transfers and deletion
are described in the repository README, section "Data and privacy".

## Layout

| Folder | Holds |
|---|---|
| `src/` | `main.ts`, the Electron main process that starts the shared web host in-process, and `options.ts` |
| `src/window/` | the native window: remembered size and position, which links leave for the system browser, and the permissions the page may ask for |
| `src/workspace/` | the project folder remembered between launches |

The chat itself is the web app's page, bundled from `apps/web/src/page/main.ts`
by `scripts/bundle.mjs`; this app adds no second agent loop.
