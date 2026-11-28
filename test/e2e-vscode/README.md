# Extension Host E2E — the artifact, in a real editor

```powershell
npm run package -w localharness-vscode    # build the bytes to be tested
npm run test:e2e-vscode                # uses the VS Code on PATH
npm run test:e2e-vscode -- --download  # or fetch a stable build into .tmp/
```

One rule holds the whole harness together: **it installs the package and never
imports the sources.** Everything the editor loads comes from
`localharness-vscode-<version>.vsix`, installed into a private
`--extensions-dir`, driven from a private `--user-data-dir`, against a private
HOME and a scripted endpoint on an ephemeral port. It cannot touch the
developer's editor, chats or configuration.

## What it proves

- the VSIX installs into a clean editor, and the extension that loads is the
  installed one (its `extensionPath` is inside this run's extensions
  directory) at the version under test;
- it activates in a real Extension Host;
- it contributes the chat and support-report commands;
- opening the chat resolves the sidebar view, creates a session against a real
  workspace folder, and that session reaches the endpoint the profile
  configures — observed from both ends, since the scripted provider records
  the probe;
- a publication interrupted by a killed process is repaired at activation,
  behind the recovery barrier, before any session can touch the files.

## What it cannot prove, and where that is proven instead

No VS Code API can press a button inside a webview, so the turn-level
behaviour — consent, patches, Accept and Undo, Stop, transcript reopening,
profile switch — is not reachable from here. Those are covered one
layer down, against the same composition:

| Layer | Where | What it drives |
| --- | --- | --- |
| Artifact | this harness | the installed VSIX in a real editor |
| Composition | [../contract/](../contract/README.md) | `activate()` and the real webview message protocol |
| Renderer | `apps/vscode-extension/scripts/check-webview.cjs` | the built `dist/webview.js` against a simulated DOM |

Their union covers the milestone's list. What no automated layer covers is a
human clicking a real pixel in a real editor: that stays a manual gate.

## Exit codes

`0` pass, `1` a check failed, `2` **not verified** — no editor could be
reached, or the editor refused to start (a pending VS Code update holds the
Windows installer mutex; `ELECTRON_RUN_AS_NODE` leaked in from a parent
editor). A gate that did not run is never reported as a gate that passed.

The run directory is removed on success and kept on failure (or with
`--keep`); it holds `e2e.log`, redacted of home paths, and `result.json`.
