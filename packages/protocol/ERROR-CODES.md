# Host error codes

Generated from `packages/protocol/src/errorCodes.ts` by `npm run error-codes`.
Do not edit this table manually. Adapter and transport codes such as `ENOENT`,
`MCP_TIMEOUT` or `LSP_TIMEOUT` are preserved externally and are intentionally
outside this host-owned registry.

| Code | Category | Retryable | Observable effect | Meaning | Operator action |
|---|---|---:|---|---|---|
| `CANCELLED` | cancellation | no | workspace_may_have_changed | The user stopped an in-flight provider or tool operation. | Inspect the transcript before deciding whether to retry. |
| `INVALID_ARGS` | input | yes | none | A model-authored tool request did not satisfy the tool contract. | Correct the arguments; do not repeat the same request unchanged. |
| `PATCH_WRITE_FAILED` | patch | yes | none | Patch publication failed and rollback restored the pre-patch state. | Fix the reported filesystem problem before retrying. |
| `POLICY_DENIED` | policy | no | none | Host policy or the operator denied the proposed effect before execution. | Change policy or grant consent only after reviewing the proposed effect. |
| `PREPARE_FAILED` | preparation | yes | none | The host could not capture the pre-execution state required for safe review. | Resolve the preparation error before attempting the mutation again. |
| `REPEATED_FAILED_CALL` | input | yes | none | The model re-sent, unchanged, a tool call that had already failed while the workspace had not changed; the host answered with the earlier failure without executing it. | None for one occurrence; a run of them means the model cannot act on the quoted failure. |
| `REVIEW_FAILED` | review | no | workspace_may_have_changed | The host could not complete the post-mutation Accept/Undo review safely. | Inspect the workspace and transcript; do not assume Accept or Undo won. |
| `ROLLBACK_INCOMPLETE` | patch | no | workspace_may_have_changed | Patch publication failed and rollback could not prove full restoration. | Stop automation and inspect the named files and recovery journal. |
| `TRANSCRIPT_INCOMPLETE` | persistence | no | external_effect_may_have_occurred | Replay found a proposed tool call without its terminal outcome. | Use workspace evidence to reconstruct the outcome; never invent success. |
| `UNKNOWN_TOOL` | input | yes | none | The provider requested a tool absent from the admitted catalog. | Use a declared tool or correct the active host/profile configuration. |
| `VERIFY_FAILED` | verification | yes | workspace_may_have_changed | Execution returned, but the independent postcondition check failed. | Treat the operation as failed and inspect the observed workspace state. |
