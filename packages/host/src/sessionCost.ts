/**
 * Format a SessionCost snapshot into a single human-readable string.
 *
 * Both surfaces (CLI, VS Code) used to render per-generation metrics in their
 * own style — CLI with `ctx N/size (%) — tok/s — N→M tok — Xs`, VS Code with
 * pills like `⛁ Context: N/M (P%)`.
 *
 * This module owns the session-level renderer. It takes a `SessionCostSnapshot`
 * (from core) and an optional context size, and produces one uniform string
 * that every host can use:
 *
 *     "session · ctx 18,402/32,768 (56%) ·
 *      123,456 prompt (101,344 reused, 22,112 prefilled) ·
 *      45,678 output · 169,134 total · 3 turns · 7 gens"
 *
 * The formatter is a pure function — no DOM, no terminal colours, no state —
 * so the hosts cannot diverge again.
 *
 * ## Two numbers, two names
 *
 * This line used to read `123,456/32,768 ctx (376%)`: the CUMULATIVE prompt
 * bill divided by the window size. Those are different quantities. Every
 * generation re-sends the prefix, so the cumulative figure counts the same
 * context tokens once per round-trip — and on llama.cpp most of that was
 * served from the KV cache rather than prefilled, which is why the number ran
 * away fastest exactly when the session was cheapest.
 *
 * `ctx` now reports occupancy from the last generation, the same sum the
 * context guard stops on, so it agrees with the threshold that actually ends
 * a turn and can no longer exceed 100%. The cumulative bill keeps its place
 * under the name it deserves — `prompt` — with the server's own account of how
 * it was served beside it, because "123k prompt, of which 101k reused" is the
 * answer to the question the old percentage provoked.
 *
 * Both halves of that account are printed. They are independent
 * measurements, not two views of one: the bill counts every generation, each
 * half counts only the generations that reported it, so a reader who subtracts
 * the reuse from the bill to get the prefill is wrong whenever the session
 * began before the endpoint started reporting them.
 */

import type { SessionCostSnapshot } from "@localharness/core";

/**
 * Format a session cost snapshot into a single line.
 *
 * @param snap — the snapshot from `sessionCost.snapshot()`
 * @param contextSize — optional n_ctx to show context pressure; omitted when
 *                       the session has never probed a server
 * @returns a single line ready to be printed or displayed
 */
export function formatSessionCost(
  snap: SessionCostSnapshot,
  contextSize?: number,
): string {
  const parts: string[] = ["session"];

  // Window occupancy — a level, reported only when a generation measured one.
  // Never derived from the cumulative bill: absent stays absent.
  if (snap.contextTokens !== undefined) {
    if (contextSize && contextSize > 0) {
      const pct = Math.round((snap.contextTokens / contextSize) * 100);
      parts.push(`ctx ${fmt(snap.contextTokens)}/${fmt(contextSize)} (${pct}%)`);
    } else {
      parts.push(`ctx ${fmt(snap.contextTokens)}`);
    }
  }

  // The cumulative prompt bill, and the server's own account of how it was
  // served. Each half is printed only where the endpoint reported it, and both
  // are printed: neither can be derived from the other, because the bill counts
  // every generation while the halves count only the generations that reported
  // them. On a session whose first answer predates the cache figures,
  // `spent - reused` is NOT what was prefilled, and a line that showed only the
  // reuse invited exactly that subtraction.
  if (snap.spent > 0) {
    const split: string[] = [];
    if (snap.cachedPrompt !== undefined) split.push(`${fmt(snap.cachedPrompt)} reused`);
    if (snap.processedPrompt !== undefined) {
      split.push(`${fmt(snap.processedPrompt)} prefilled`);
    }
    parts.push(
      split.length > 0
        ? `${fmt(snap.spent)} prompt (${split.join(", ")})`
        : `${fmt(snap.spent)} prompt`,
    );
  }

  // Output tokens — the completion bill.
  if (snap.outputSpent > 0) {
    parts.push(`${fmt(snap.outputSpent)} output`);
  }

  // Total token bill.
  if (snap.totalTokens > 0) {
    parts.push(`${fmt(snap.totalTokens)} total`);
  }

  // Turn and generation counts.
  if (snap.turnCount > 0) {
    parts.push(`${snap.turnCount} turn${snap.turnCount !== 1 ? "s" : ""}`);
  }
  if (snap.generationCount > 0) {
    parts.push(`${snap.generationCount} gen${snap.generationCount !== 1 ? "s" : ""}`);
  }

  return parts.join(" · ");
}

/**
 * Format a number with thousands separators — same locale as the rest of the
 * codebase (en-US).
 */
function fmt(n: number): string {
  return n.toLocaleString("en-US");
}
