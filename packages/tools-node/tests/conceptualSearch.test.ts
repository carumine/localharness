import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  conceptualCodeSearch,
  looksConceptual,
  type ConceptualCandidate,
} from "../src/analysis/retrieval/conceptualSearch.js";

async function sourceFixture(): Promise<{
  root: string;
  candidates: ConceptualCandidate[];
}> {
  const root = await mkdtemp(join(tmpdir(), "localharness-conceptual-"));
  await mkdir(join(root, "src"), { recursive: true });
  const sources = {
    "src/workspaceBoundary.ts": `
      import { realpath } from "node:fs/promises";
      export async function resolveSafeWorkspacePath(root: string, candidate: string) {
        const physicalRoot = await realpath(root);
        const physicalCandidate = await realpath(candidate);
        if (!physicalCandidate.startsWith(physicalRoot)) {
          throw new Error("path resolves outside workspace; symlink escape rejected");
        }
        return physicalCandidate;
      }
    `,
    "src/patchTransaction.ts": `
      export async function commitPatch(snapshot: Map<string, string>) {
        try { await writeEveryFile(); }
        catch (error) { await restoreSnapshot(snapshot); throw error; }
      }
    `,
    "src/renderButton.ts": `
      export function renderButton(label: string) {
        return '<button>' + label + '</button>';
      }
    `,
    "src/policy.ts": `
      export function decideAdmission(readonly: boolean) {
        return readonly ? "allow" : "needs_confirmation";
      }
    `,
  };
  const candidates: ConceptualCandidate[] = [];
  for (const [file, content] of Object.entries(sources)) {
    const absolute = join(root, ...file.split("/"));
    await writeFile(absolute, content, "utf8");
    candidates.push({ file, absolute });
  }
  return { root, candidates };
}

describe("conceptualCodeSearch", () => {
  it("maps an Italian behavior question onto English code terminology", async () => {
    const { candidates } = await sourceFixture();
    const report = await conceptualCodeSearch(
      candidates,
      "dove impedisce ai collegamenti simbolici di uscire dal workspace",
      5,
    );

    expect(report.results[0]).toMatchObject({
      file: "src/workspaceBoundary.ts",
      startLine: 1,
    });
    expect(report.results[0]!.matchedTerms).toContain("symlink");
    expect(report.engine).toBe("local-code-bm25-v1");
    expect(report.truncated).toBe(false);
  });

  it("finds rollback behavior without requiring the literal query text", async () => {
    const { candidates } = await sourceFixture();
    const report = await conceptualCodeSearch(
      candidates,
      "come ripristina tutti i file se una patch fallisce a meta",
      3,
    );

    expect(report.results[0]?.file).toBe("src/patchTransaction.ts");
    expect(report.results[0]?.matchedTerms).toContain("rollback");
  });

  it("maps consent language onto the admission-policy implementation", async () => {
    const { candidates } = await sourceFixture();
    const report = await conceptualCodeSearch(
      candidates,
      "dove decide se una operazione deve chiedere conferma",
      3,
    );

    expect(report.results[0]?.file).toBe("src/policy.ts");
    expect(report.results[0]?.matchedTerms).toContain("policy");
  });

  it("reports bounded partial coverage instead of pretending absence", async () => {
    const { candidates } = await sourceFixture();
    const report = await conceptualCodeSearch(
      candidates,
      "dove viene controllato il confine del workspace",
      5,
      { maxFiles: 1 },
    );

    expect(report.filesScanned).toBe(1);
    expect(report.truncated).toBe(true);
  });

  it("only routes natural-language-shaped queries to conceptual retrieval", () => {
    expect(looksConceptual("dove viene verificato il confine del workspace")).toBe(true);
    expect(looksConceptual("resolveRealWithinWorkspace")).toBe(false);
    expect(looksConceptual("interface.*Repository")).toBe(false);
    expect(looksConceptual("src/core/policy.ts")).toBe(false);
  });
});
