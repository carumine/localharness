# Live smoke — against a model that can be wrong

Everything else in `test/` uses a scripted endpoint, so it can assert exact
outcomes. These do the opposite: a real `llama-server` answers, its output is
nobody's to predict, and the assertions are about the **host** — consent is
asked before a change is kept, Undo restores what was there, Stop ends the
turn. None of them scores the model.

```powershell
# start your own server first, then:
node test/live-smoke/record.mjs --api-base http://127.0.0.1:8080/v1
node test/live-smoke/agentic-turn.mjs --api-base http://127.0.0.1:8080/v1
$env:LOCALHARNESS_LIVE_API_BASE = "http://127.0.0.1:8080/v1"; npm run test:live-vscode
```

| File | What it does |
| --- | --- |
| `record.mjs` | asks the server what it is (build, model, n_ctx, capabilities) and prints a manifest block. Two GETs, no tokens |
| `agentic-turn.mjs` | gives the shipped CLI one real bug to fix in a scratch workspace, then **executes** the fixed function instead of believing the transcript |
| `vscode-live.test.mjs` | drives the real `ChatViewProvider` with the renderer's own messages: accept, undo, Stop |

Nothing touches the operator's config, chats or journals: every run builds an
isolated HOME under `.tmp/`.

## Thermals are part of the measurement

Measured on a laptop GPU: a continuous agentic session with a
35B MoE takes the GPU from ~65 °C to the launcher's 82 °C guard in 20-25 s, and
the guard — correctly — kills the server. Every later check then fails for a
reason that has nothing to do with the code.

So the suite waits for the GPU to come back below 72 °C before each turn
(`LOCALHARNESS_LIVE_COOL_C` changes it, `0` disables it on hardware that does not
need it), and a full live pass on the primary model may still need splitting
across cooler runs. The bench already knew this discipline for benchmark campaigns;
it applies to release smokes too.

## A skipped live test is not a passing one

Without `LOCALHARNESS_LIVE_API_BASE` the suite skips and says so on stderr. That
is a gate that did not run — never one that passed.
