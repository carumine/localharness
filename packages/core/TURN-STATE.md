# Turn state machine

Generated from `packages/core/src/turn/stateMachine.ts` by `npm run turn-state`.
The table is executable: `TurnPhaseMachine` rejects transitions absent here.
Budget, warning and recovery policy remains in the orchestrator; this model
documents the coarse host-owned lifecycle rather than pretending every counter
is a separate state.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> generating: human_input
    generating --> evaluating: provider_message
    generating --> generating: recovery
    evaluating --> generating: recovery
    evaluating --> executing: tool_batch
    executing --> generating: recovery
    executing --> generating: next_generation
    generating --> stopped: stop
    evaluating --> stopped: stop
    executing --> stopped: stop
    stopped --> [*]
```

| From | Event | To | Meaning |
|---|---|---|---|
| idle | `human_input` | generating | Begin one externally initiated turn. |
| generating | `provider_message` | evaluating | Adopt one complete provider response as history. |
| generating | `recovery` | generating | Retry an aborted or malformed generation with host evidence. |
| evaluating | `recovery` | generating | Request another generation after an evaluation guard. |
| evaluating | `tool_batch` | executing | Admit and execute the bounded tool-call batch. |
| executing | `recovery` | generating | Retry after a recoverable tool-loop condition. |
| executing | `next_generation` | generating | Return verified tool outcomes to the provider. |
| generating | `stop` | stopped | Stop before a provider message is accepted. |
| evaluating | `stop` | stopped | Stop after evaluating a provider message. |
| executing | `stop` | stopped | Stop during or after the tool batch. |
