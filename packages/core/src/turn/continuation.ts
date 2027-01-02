/**
 * Host messages that push one more iteration out of a turn the model ended too
 * early, and the detection rules that decide when that is legitimate. All of
 * them are host-authored: the model never sees them as its own words, and none
 * of them assert anything about workspace state.
 */

/**
 * Recovery after a tool call whose arguments never parsed.
 *
 * TASK-NEUTRAL on purpose. The previous wording said "retry
 * with one small apply_patch call", which is wrong advice whenever the call
 * that broke was not an edit: received live on a read, on a read-only task,
 * it told the model to patch something it had no reason to patch. Host text
 * that assumes the shape of the task is just as misleading.
 *
 * What it may say is what the host actually knows: the arguments did not
 * parse. Which tool to use next is the model's business, and the advice to
 * keep a change small survives only in the form that applies to any call.
 */
export const MALFORMED_TOOL_CALL_RECOVERY =
  "The previous generation produced a tool call whose arguments were malformed or truncated. " +
  "Retry now with the same tool and corrected arguments, or a different tool if that one cannot work. " +
  "Keep the call small enough to emit completely, and split a large operation into several verified steps.";

/**
 * Bounded escape hatch after a generation collapsed into repetition.
 *
 * In one benchmark campaign this was the dominant failure: Gemma repeating a
 * Java signature, Qwen repeating a line of its own reasoning, both around half
 * the context window rather than at its limit. The collapse is a property of
 * one generation, and the aborted stream contributed no assistant message, so a
 * single retry from clean history is worth more than ending the turn — provided
 * the retry asks for a materially smaller output instead of the same one again.
 */
export const DEGENERATE_OUTPUT_RECOVERY =
  "<host-turn-continuation>\n" +
  "The host aborted your previous generation: it had collapsed into repeating the same lines. " +
  "That output was discarded and nothing was written. Do not restate the repeated text. " +
  "Emit one materially smaller step now — a single tool call, the smallest useful edit, " +
  "and no rehearsal of unchanged content. If a change is too large to emit at once, split it and start with the first part.\n" +
  "</host-turn-continuation>";

/*
 * The generic IDENTICAL_CALL_RECOVERY constant was REMOVED.
 *
 * It said "use the existing observations to choose a different tool", with no
 * evidence attached. Local models were measured repeating that nudge verbatim
 * instead of acting on it, which is why identicalCallRecoveryMessage() below
 * was written to carry the blocked call and its cached outcome. Once the
 * evidence-bearing version became the one the orchestrator calls, the constant
 * was the leftover of an experiment that had already failed — exported,
 * referenced nowhere, and still readable as if it were an option.
 */

/*
 * identicalCallRecoveryMessage() was REMOVED together with
 * the recovery it served. Replayed against nine real stall points, it did not
 * reduce repetition of the stuck call (21% -> 24%) and moved the model from
 * attempting a change to reading again. The decision is preserved in the
 * current behaviour of the coordinator and in the regression tests.
 */

/**
 * A generation with no visible text and no tool call delivered nothing. In a
 * benchmark task Qwen closed a turn with 104 tokens of reasoning only, after
 * reading eight files and changing none, and the turn was recorded as
 * completed. Two cases in 285 completed benchmark turns.
 */
export const EMPTY_ANSWER_RECOVERY =
  "<host-turn-continuation>\n" +
  "Your previous generation ended with no visible text and no tool call, so nothing was delivered and the task is not finished by it. " +
  "If work remains, continue now with a tool call. If the work is done, write the final answer as plain text: what you changed and how you verified it.\n" +
  "</host-turn-continuation>";

/** Recovery after a visible answer that merely published its reasoning. */
export const COPIED_REASONING_RECOVERY =
  "<host-turn-continuation>\n" +
  "Your previous answer repeated your reasoning instead of delivering a final answer. " +
  "The host discarded that answer; it was not added to the chat history. " +
  "If work remains, continue now with a tool call. If the work is done, write the final answer in your own words: what you changed and how you verified it.\n" +
  "</host-turn-continuation>";

/** One host request when a final-looking answer leaves plan steps unfinished. */
export const INCOMPLETE_PLAN_RECOVERY =
  "<host-turn-continuation>\n" +
  "The host plan still has unfinished steps, listed in the plan reminder. Continue the work now with a tool call, or explain why the work is complete. " +
  "This is the host's one continuation request for this turn.\n" +
  "</host-turn-continuation>";

/**
 * Tool-call markup written as plain text: the model meant to call a tool, but
 * the call never reached the host. In a benchmark task GLM
 * answered with three `<invoke name="read_file">` blocks as text, and the turn
 * was recorded as completed with nothing done.
 */
export const TEXTUAL_TOOL_CALL =
  /^\s*(?:<invoke name="[\w.-]+">|<tool_call>|<function=[\w.-]+>|<\|tool_call)/mu;

export const TEXTUAL_TOOL_CALL_RECOVERY =
  "<host-turn-continuation>\n" +
  "Your previous answer contained tool-call markup as plain text, so no tool ran. " +
  "Call the tools through the tool-calling interface, not as text, or write the final answer if the work is done.\n" +
  "</host-turn-continuation>";
