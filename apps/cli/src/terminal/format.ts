/**
 * Terminal presentation for the CLI renderer.
 *
 * Two rules, and they are the reason this file exists instead of scattered
 * escape codes:
 *
 * 1. **Colour only on a TTY.** The CLI is the scriptable surface: its plain
 *    output is a contract with whatever parses it. `stdout.isTTY` is false in
 *    a pipe, a file redirect and CI, and there the output stays byte-identical
 *    to what it was before colour existed. `NO_COLOR` (the de-facto standard)
 *    and `FORCE_COLOR` both override the detection.
 *
 * 2. **Colour carries meaning, never decoration.** Green is host-verified,
 *    red is a real failure, yellow is the host intervening. A reader who is
 *    colour-blind, or reading a log file, loses nothing: every colour is
 *    redundant with a word that is already there.
 */

const NAMED = {
  reset: "[0m",
  dim: "[2m",
  bold: "[1m",
  red: "[31m",
  green: "[32m",
  yellow: "[33m",
  blue: "[34m",
  cyan: "[36m",
  grey: "[90m",
} as const;

export type ColourName = Exclude<keyof typeof NAMED, "reset">;

/**
 * Whether this stream should carry escape codes. Read once per call rather
 * than cached, so a test can flip the environment without reloading the module.
 */
export function colourEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0") return true;
  return stream.isTTY === true;
}

/** Wrap text in one colour, or return it untouched when colour is off. */
export function paint(
  text: string,
  colour: ColourName,
  stream: { isTTY?: boolean } = process.stdout,
): string {
  if (!colourEnabled(stream)) return text;
  return `${NAMED[colour]}${text}${NAMED.reset}`;
}

/** Compact byte size for a single observation: 812 B, 3,7 KB, 1,2 MB. */
export function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(".", ",")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

const MAX_VALUE_CHARS = 60;

function short(value: unknown): string {
  if (typeof value === "string") {
    const oneLine = value.replace(/\s+/gu, " ").trim();
    return oneLine.length > MAX_VALUE_CHARS ? `${oneLine.slice(0, MAX_VALUE_CHARS)}…` : oneLine;
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * One readable line of arguments per tool, instead of the whole JSON object.
 *
 * The old renderer printed `JSON.stringify(arguments)`, which for a file tool
 * meant a whole file — newlines escaped — on a single terminal line. The
 * change is already visible in the diff the tool reports; what a human needs
 * here is which file is being touched and how big the change is.
 *
 * Unknown tools fall back to the previous behaviour, bounded: a tool added
 * later must degrade to something readable rather than to nothing.
 */
export function describeArguments(tool: string, args: Record<string, unknown>): string {
  const value = (key: string): string | undefined => {
    const raw = args[key];
    return raw === undefined || raw === null ? undefined : short(raw);
  };

  switch (tool) {
    case "write_file": {
      const content = typeof args.content === "string" ? args.content : "";
      return `${value("path") ?? "?"}, ${content.length} characters`;
    }
    case "edit_file":
      return `${value("path") ?? "?"}${args.replace_all === true ? ", every occurrence" : ""}`;
    case "delete_file":
      return value("path") ?? "?";
    case "read_file": {
      const path = value("path") ?? "?";
      const from = args.start_line;
      const to = args.end_line;
      return from || to ? `${path}:${from ?? ""}-${to ?? ""}` : path;
    }
    case "search_text": {
      const query = value("query") ?? "?";
      return args.regex === true ? `/${query}/ (regex)` : `"${query}"`;
    }
    case "find_files":
      return value("pattern") ?? "?";
    case "run_command":
      return value("command") ?? "?";
    case "get_dependencies":
      return value("file") ?? "?";
    case "git_diff":
    case "git_log":
    case "git_blame":
    case "git_status":
      return value("path") ?? value("ref") ?? "";
    case "update_plan": {
      const items = Array.isArray(args.items) ? args.items.length : 0;
      return items === 0 ? "plan cleared" : `${items} ${items === 1 ? "item" : "items"}`;
    }
    default: {
      const rendered = JSON.stringify(args) ?? "";
      return rendered.length > 120 ? `${rendered.slice(0, 120)}…` : rendered;
    }
  }
}
