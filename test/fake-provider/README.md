# Scripted provider

A deterministic OpenAI-compatible server: the model, replaced by a script.

The unit suite substitutes a `GenerateFn` and stops one layer above the
transport, which skips exactly what breaks in the field — SSE framing, tool
call arguments split across chunks, a stream aborted mid-token, an endpoint
answering 500 instead of a delta. This server speaks that wire protocol, so
tests can cross a real socket without a real model.

## Use it from a test

```js
import { startFakeProvider } from "../fake-provider/server.mjs";
import { say, writeFile } from "../fake-provider/scripts.mjs";

const provider = await startFakeProvider({
  turns: [writeFile("src/a.txt", ["hello"]), say("done")],
});
// point a profile at provider.apiBase, run the host, then read
provider.chatRequests();   // every generation, with the messages it carried
await provider.close();
```

One scripted turn is handed out per `POST /v1/chat/completions`, in order. When
the script runs out the server answers **500**: a host that made one more call
than the scenario expected is a finding, not a detail to smooth over. Pass
`repeatLast: true` when the number of generations is genuinely open (a retry
loop, a continuation).

## Use it by hand

```powershell
node test/fake-provider/main.mjs --script <your-script>.mjs --port 0
```

The script is a module you write, exporting `turns` or `createTurns()` built
with the helpers in `scripts.mjs`; a JSON file holding the array works too.

It prints the bound port as one JSON line, and writes it to `--port-file` when
asked. That is how the Extension Host E2E gives a real editor an endpoint it
can reach.

## What a turn can be

`text`, `reasoning`, `toolCalls` (with `splitAfter` to fragment the arguments),
`finishReason`, `usage` — or a failure: `status` + `body` for an endpoint
error, `hang: true` for a generation that never ends on its own, which is how
Stop and cancellation are tested. Every request is recorded, and a request the
client abandoned is marked `aborted`, so "the turn was cancelled" can be
checked at the socket instead of in the UI.

Endpoints served: `GET /v1/models`, `GET /props`, `GET /health` and
`POST /v1/chat/completions`. `props: false` reproduces
a remote OpenAI-compatible catalog that has no `/props` at all.
