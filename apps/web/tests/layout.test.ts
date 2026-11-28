import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The folders of `src/` are sides of a wire, and the wire is the boundary.
 *
 * `page/` is bundled for the browser and reaches the host only over HTTP and
 * the event stream, so an import from `host/` would drag Node code into the
 * bundle — or, worse, work by accident. `voice/` is shared by both sides and
 * must depend on neither.
 */
const src = fileURLToPath(new URL("../src/", import.meta.url));

function sourcesUnder(folder: string): string[] {
  const root = join(src, folder);
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    if (statSync(path).isDirectory()) return sourcesUnder(join(folder, name));
    return name.endsWith(".ts") ? [join(folder, name)] : [];
  });
}

function importsOf(folder: string): { file: string; specifier: string }[] {
  return sourcesUnder(folder).flatMap((file) =>
    [...readFileSync(join(src, file), "utf8").matchAll(/from "(\.[^"]+)"/g)].map((match) => ({
      file,
      specifier: match[1]!,
    })),
  );
}

describe("the web app's folders", () => {
  it("keep the page free of host code, at any depth", () => {
    expect(sourcesUnder("page").length).toBeGreaterThan(10);
    expect(importsOf("page").filter(({ specifier }) => /(^|\/)host\//.test(specifier))).toEqual([]);
  });

  it("keep the shared voice code free of either side", () => {
    expect(
      importsOf("voice").filter(({ specifier }) => /^\.\.\/(host|page)\//.test(specifier)),
    ).toEqual([]);
  });

  it("keep the page from asking for anything a browser cannot ask for", () => {
    // The page is shared with the desktop shell, which keeps mode and workspace
    // on its native menu. Nothing here reaches for an Electron bridge, which is
    // what let the unused one be removed rather than wired up.
    for (const file of sourcesUnder("page")) {
      expect(readFileSync(join(src, file), "utf8"), file).not.toContain("localHarnessDesktop");
    }
  });
});
