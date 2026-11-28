# Contract suite — the same scenarios against every host

```powershell
npm run build          # the CLI arm runs the shipped dist, not the sources
npm run test:contract
```

The unit suite proves each part in isolation. This one asks a different
question: **do the CLI and the VS Code extension behave the same where they
promise to?** They are two compositions of one core, and a feature can be
correct in the core and incomplete at an edge — that gap is what these tests
exist to find.

## How it is built

One scenario, two drivers, no rewritten expectations.

| Piece | What it is |
| --- | --- |
| [scenarios.mjs](scenarios.mjs) | The world, the model's scripted answers, the steps and the postconditions — written once |
| [hosts/cli.mjs](hosts/cli.mjs) | `node apps/cli/dist/main.js` as a child process, answering its prompts on stdin |
| [hosts/vscode.mjs](hosts/vscode.mjs) | The extension's real `activate()`, driven through the webview message protocol |
| [../fake-provider/](../fake-provider/README.md) | A scripted OpenAI-compatible endpoint, so a real socket is crossed |

Postconditions are read from the **transcript JSONL and the workspace**, never
from what a host printed. That is what makes one expectation fit both hosts:
the audit log is the system's own record of what happened.

## Deliberate differences are parameters, not exceptions

Where the hosts genuinely differ, the scenario says so and says why:

- **Consent.** The CLI asks before the tool runs; VS Code admits a reviewed
  file tool and asks afterwards, against the diff it produced. The
  postcondition is identical either way — a refusal leaves nothing on disk.
- **Stop.** The CLI's Stop is Ctrl+C, a terminal signal a pipe cannot deliver
  and Windows cannot portably send to a child. The CLI is excluded from that
  scenario with that reason printed in the runner output.
- **Support report.** Both have one, reached two different ways — a slash
  command and an editor command — and the scenario compares
  the cause code and the absence of the sentinel credential, never the
  presentation.

An excluded host appears as a skipped test whose name carries the reason, so
the matrix is readable from the runner output without opening a file.

## Adding a scenario

Add it to `SCENARIOS`. Give it the hosts it applies to, a reason for each host
it does not, the scripted turns, a `drive` that uses only the shared handle
(`send`, `stop`, `setConsent`, `switchProfile`, `diagnostics`) and an `expect` that
reads events and files. If a new scenario needs a host-specific control, add
that control to both adapters or exclude the host that lacks it — never
weaken the assertion for one of them.
