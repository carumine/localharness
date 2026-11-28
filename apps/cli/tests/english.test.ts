/**
 * The CLI speaks English by design. The web page has its own i18n with
 * Italian; the terminal does not. The history service's protocol is English
 * too (`/entries`, `session`, …), so packages/host/src/history.ts is checked
 * like every other host file.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeArguments } from "../src/terminal/format.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

function sources(directory: string): string[] {
  return readdirSync(join(repo, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Phrases the CLI used to print, and words that only Italian text has. */
const ITALIAN = [/\bTu ›/u, /Registrare/u, /sconosciut/u, /non disponibile/u, /svuotat/u, /\[s\/N\]/u, /\busa \/help/u, /\bquesta\b/u, /\bdella\b/u, /\bregole\b/u, /ultimo stop/u, /\bimmagine\b/u, /\bContesto\b/u];

describe("CLI text in English", () => {
  it("prints no Italian from apps/cli/src or the host's shared texts", () => {
    const files = [...sources("apps/cli/src"), ...sources("packages/host/src")];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const pattern of ITALIAN) expect(pattern.test(text), `${file} matches ${pattern}`).toBe(false);
    }
  });

  it("describes a plan update in English", () => {
    expect(describeArguments("update_plan", { items: [] })).toBe("plan cleared");
    expect(describeArguments("update_plan", { items: [{}] })).toBe("1 item");
    expect(describeArguments("update_plan", { items: [{}, {}, {}] })).toBe("3 items");
  });

  it("the README shows the English prompt", () => {
    const readme = readFileSync(join(repo, "README.md"), "utf8");
    expect(readme).toContain("`You ›`");
    expect(readme).not.toContain("`Tu ›`");
  });
});
