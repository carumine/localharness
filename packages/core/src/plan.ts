import type {
  PlanItem,
  PlanSnapshot,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
} from "@localharness/protocol";
import type { Transcript } from "./transcript.js";

export const UPDATE_PLAN_TOOL_NAME = "update_plan";
/**
 * Twenty, not twelve: of 212 plans in recorded transcripts two
 * were refused for having thirteen and fourteen steps. The plan rides at the
 * tail of every request, so the ceiling stays; it only stops sitting just
 * under what a long task needs.
 */
const MAX_PLAN_ITEMS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_EXPLANATION_CHARS = 500;
const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * The last sentence of the description is there for the round trips. Of 866
 * recorded generations that called tools, 47 called
 * update_plan and nothing else — 38 minutes spent ticking a box, 33 of them
 * in the middle of a turn with the next edit or read following on its own.
 */
export const UPDATE_PLAN_TOOL_SPEC = {
  name: UPDATE_PLAN_TOOL_NAME,
  description:
    "Replace the host-owned action plan with a complete ordered snapshot. Use for tasks needing more than two steps, update statuses only after real progress, and pass an empty items array to clear an obsolete plan. Never resubmit the current items unchanged: execute or verify the in-progress step first. If inspection shows the requested implementation already exists, verify it, mark the remaining items done, and finish instead of inventing edits. This changes transcript state only, never workspace files, so send it in the same response as your next tool call rather than on its own.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        maxItems: MAX_PLAN_ITEMS,
        description: "Complete ordered plan snapshot; omitted old items are removed.",
        items: {
          type: "object",
          properties: {
            id: {
              type: "string",
              pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$",
              description: "Stable short identifier within this plan.",
            },
            title: { type: "string", minLength: 1, maxLength: MAX_TITLE_CHARS },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "done"],
            },
          },
          required: ["id", "title", "status"],
          additionalProperties: false,
        },
      },
      explanation: {
        type: "string",
        maxLength: MAX_EXPLANATION_CHARS,
        description: "Optional short reason for this revision.",
      },
    },
    required: ["items"],
    additionalProperties: false,
  },
  // Readonly means workspace/external state is untouched, so policy may allow
  // this host bookkeeping tool without a filesystem confirmation dialog.
  readonly: true,
} as const;

/**
 * Versioned, transcript-backed plan state. Updates replace the whole snapshot
 * atomically, which keeps replay deterministic and prevents partial status
 * changes from leaving the UI and provider with different plans.
 */
export class PersistentPlan {
  private current: PlanSnapshot;

  constructor(
    private readonly transcript: Transcript,
    initial?: PlanSnapshot,
  ) {
    this.current = initial ? cloneSnapshot(initial) : { revision: 0, items: [] };
  }

  snapshot(): PlanSnapshot {
    return cloneSnapshot(this.current);
  }

  reminder(): string | undefined {
    if (this.current.items.length === 0) {
      // Earlier reminders stay in provider history, so explicitly retire them.
      return this.current.revision > 0
        ? `[Host plan revision ${this.current.revision} is empty; previous plan reminders no longer apply.]`
        : undefined;
    }
    return [
      `[Host plan revision ${this.current.revision}; update it with ${UPDATE_PLAN_TOOL_NAME} only after verified progress. Never resubmit unchanged items.]`,
      ...this.current.items.map(
        (item) => `- [${item.status}] ${item.id}: ${item.title}`,
      ),
    ].join("\n");
  }

  tool(): ToolAdapter {
    return {
      spec: UPDATE_PLAN_TOOL_SPEC,
      execute: async (args): Promise<RawExecution> => {
        try {
          const parsed = parsePlanArguments(args);
          if (samePlanItems(this.current.items, parsed.items)) {
            return {
              observations: [
                {
                  timestamp: new Date().toISOString(),
                  source: "system",
                  message:
                    `plan unchanged at revision ${this.current.revision}; do not call update_plan again until verified progress changes an item status or scope`,
                },
              ],
              changedPaths: [],
              error: {
                code: "PLAN_UNCHANGED",
                message:
                  "the submitted plan items are identical to the current plan. Do not repeat update_plan. Execute or verify the in-progress work; if the requested implementation already exists, run the relevant test/build, mark remaining items done, and finish.",
              },
            };
          }
          const revision = this.current.revision + 1;
          this.current = { revision, ...parsed };
          this.transcript.append({ type: "plan_updated", ...cloneSnapshot(this.current) });
          const shortened = shortenedTitles(args, parsed.items);
          return {
            observations: [
              {
                timestamp: new Date().toISOString(),
                source: "system",
                message:
                  planSummary(this.current) +
                  (shortened > 0
                    ? `; ${shortened} title(s) were cut to one line of ${MAX_TITLE_CHARS} characters`
                    : ""),
              },
            ],
            changedPaths: [],
            verificationHint: {
              revision,
              digest: snapshotDigest(this.current),
            },
          };
        } catch (error) {
          return {
            observations: [],
            changedPaths: [],
            error: {
              code: "INVALID_PLAN",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
      verify: async (_args, raw): Promise<Verification> => {
        const revision = raw.verificationHint?.revision;
        const digest = raw.verificationHint?.digest;
        if (
          revision !== this.current.revision ||
          digest !== snapshotDigest(this.current)
        ) {
          return {
            status: "failure",
            details: "plan state changed before its revision could be verified",
          };
        }
        return {
          status: "success",
          details: planSummary(this.current),
          evidence: `revision=${this.current.revision}; digest=${digest}`,
        };
      },
    };
  }
}

/** Last complete snapshot wins; malformed historical shapes are ignored. */
export function latestPlanFromEvents(
  events: readonly TranscriptEvent[],
): PlanSnapshot | undefined {
  let latest: PlanSnapshot | undefined;
  for (const event of events) {
    if (event.type !== "plan_updated") continue;
    try {
      const parsed = parsePlanArguments({
        items: event.items,
        ...(event.explanation === undefined
          ? {}
          : { explanation: event.explanation }),
      });
      if (!Number.isSafeInteger(event.revision) || event.revision < 1) continue;
      if (latest && event.revision <= latest.revision) continue;
      latest = { revision: event.revision, ...parsed };
    } catch {
      // A hand-edited or torn historical line cannot poison the whole chat.
    }
  }
  return latest ? cloneSnapshot(latest) : undefined;
}

function parsePlanArguments(
  args: Record<string, unknown>,
): Omit<PlanSnapshot, "revision"> {
  if (!Array.isArray(args.items)) throw new Error("items must be an array");
  if (args.items.length > MAX_PLAN_ITEMS) {
    throw new Error(`items must contain at most ${MAX_PLAN_ITEMS} entries`);
  }
  const ids = new Set<string>();
  let inProgress = 0;
  const items: PlanItem[] = args.items.map((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`items[${index}] must be an object`);
    }
    const item = raw as Record<string, unknown>;
    const unknown = Object.keys(item).filter(
      (key) => key !== "id" && key !== "title" && key !== "status",
    );
    if (unknown.length > 0) {
      throw new Error(`items[${index}] has unknown key "${unknown[0]}"`);
    }
    if (typeof item.id !== "string" || !PLAN_ID.test(item.id)) {
      throw new Error(`items[${index}].id is invalid`);
    }
    if (ids.has(item.id)) throw new Error(`duplicate plan id "${item.id}"`);
    ids.add(item.id);
    if (typeof item.title !== "string" || item.title.trim() === "") {
      throw new Error(`items[${index}].title must be a non-empty string`);
    }
    if (
      item.status !== "pending" &&
      item.status !== "in_progress" &&
      item.status !== "done"
    ) {
      throw new Error(`items[${index}].status is invalid`);
    }
    if (item.status === "in_progress") inProgress += 1;
    return { id: item.id, title: planTitle(item.title), status: item.status };
  });
  if (inProgress > 1) throw new Error("at most one plan item may be in_progress");

  const explanation = args.explanation;
  if (
    explanation !== undefined &&
    (typeof explanation !== "string" ||
      explanation.length > MAX_EXPLANATION_CHARS ||
      containsControlCharacter(explanation))
  ) {
    throw new Error(`explanation must be one line up to ${MAX_EXPLANATION_CHARS} characters`);
  }
  return {
    items,
    ...(typeof explanation === "string" && explanation.trim() !== ""
      ? { explanation: explanation.trim() }
      : {}),
  };
}

/**
 * A title as the plan keeps it: one line, at most MAX_TITLE_CHARS.
 *
 * A title that is too long or spans two lines used to fail the whole call.
 * In recorded transcripts that was 21 of 212 plans — titles of
 * 201 to 288 characters — each costing a generation to say the same thing
 * shorter, and each counted as a failed call. The limit is there to bound
 * what rides at the tail of every request, and cutting the title serves that
 * as well as refusing it does; `shortenedTitles` tells the model it happened.
 */
function planTitle(raw: string): string {
  const oneLine = [...raw]
    .map((character) => (character.charCodeAt(0) < 32 ? " " : character))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length <= MAX_TITLE_CHARS
    ? oneLine
    : `${oneLine.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

/** How many titles of a submitted plan are not kept exactly as they were sent. */
function shortenedTitles(args: Record<string, unknown>, kept: readonly PlanItem[]): number {
  const sent = Array.isArray(args.items) ? args.items : [];
  return kept.filter((item, index) => {
    const title = (sent[index] as { title?: unknown } | undefined)?.title;
    return typeof title === "string" && title.trim() !== item.title;
  }).length;
}

function planSummary(plan: PlanSnapshot): string {
  const done = plan.items.filter((item) => item.status === "done").length;
  return plan.items.length === 0
    ? `plan revision ${plan.revision} cleared`
    : `plan revision ${plan.revision} verified (${done}/${plan.items.length} done)`;
}

function containsControlCharacter(text: string): boolean {
  return [...text].some((character) => character.charCodeAt(0) < 32);
}

function snapshotDigest(snapshot: PlanSnapshot): string {
  return JSON.stringify(snapshot);
}

function samePlanItems(
  left: readonly PlanItem[],
  right: readonly PlanItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.id === right[index]?.id &&
        item.title === right[index]?.title &&
        item.status === right[index]?.status,
    )
  );
}

function cloneSnapshot(snapshot: PlanSnapshot): PlanSnapshot {
  return {
    revision: snapshot.revision,
    items: snapshot.items.map((item) => ({ ...item })),
    ...(snapshot.explanation === undefined
      ? {}
      : { explanation: snapshot.explanation }),
  };
}
