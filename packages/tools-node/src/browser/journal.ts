/**
 * The journal of a browser session: one step per tool call, written by the
 * host at the moment of the action. The report is built from it (the model
 * adds only title, summary and its own verdict), and each step keeps a portable
 * Playwright locator so a later version can export the session as a test
 * without re-reading the page.
 */

export interface JournalStep {
  n: number;
  at: string;
  tool: string;
  /** `button "Save"`, or the URL for an open. */
  target?: string;
  /** `getByRole('button', { name: 'Save' })`, computed when the step ran. */
  locator?: string;
  ok: boolean;
  /** One line: what happened, or the error code and message. */
  detail: string;
  durationMs: number;
  url?: string;
  network: string[];
  consoleErrors: string[];
  screenshot?: string;
  /** Present for browser_wait with `check`. */
  check?: { label: string; passed: boolean };
  /** Download recorded during the step. */
  downloads?: string[];
}

const ROLE_FOR_PLAYWRIGHT: Record<string, string> = {
  clickable: "",
  file: "",
};

function jsString(value: string): string {
  return `'${value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'")}'`;
}

/**
 * The portable locator of a node: by role and name, `.nth(i)` when several
 * share them; by label for an unnamed-role field; by text as the last resort.
 */
export function portableLocator(target: { role: string; name: string; nth: number; count: number }): string | undefined {
  const role = ROLE_FOR_PLAYWRIGHT[target.role] ?? target.role;
  if (target.name === "" && role === "") return undefined;
  let locator: string;
  if (role !== "") {
    locator =
      target.name === ""
        ? `getByRole(${jsString(role)})`
        : `getByRole(${jsString(role)}, { name: ${jsString(target.name)}, exact: true })`;
  } else if (target.role === "file") {
    locator = `getByLabel(${jsString(target.name)})`;
  } else {
    locator = `getByText(${jsString(target.name)}, { exact: true })`;
  }
  return target.count > 1 ? `${locator}.nth(${target.nth})` : locator;
}

export class Journal {
  private readonly steps: JournalStep[] = [];
  readonly startedAt = new Date();

  add(step: Omit<JournalStep, "n" | "at">): JournalStep {
    const full: JournalStep = { n: this.steps.length + 1, at: new Date().toISOString(), ...step };
    this.steps.push(full);
    return full;
  }

  all(): readonly JournalStep[] {
    return this.steps;
  }

  get length(): number {
    return this.steps.length;
  }

  last(): JournalStep | undefined {
    return this.steps.at(-1);
  }
}
