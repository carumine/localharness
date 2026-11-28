/**
 * analyze_change — one bounded, read-only impact snapshot composed from the
 * already-verified dependency and LSP adapters. The tool does not claim to be
 * a compiler: it reports provider gaps and partial sections explicitly so an
 * empty result is never mistaken for proof that a change is safe.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { RawExecution, ToolAdapter, ToolError, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  requireString,
  resolveRealWithinWorkspace,
  statKind,
  ToolArgumentError,
} from "../common.js";
import { dependencyTool } from "./dependencyTools.js";

const DEFAULT_MAX_RESULTS = 20;
const HARD_MAX_RESULTS = 50;
const MAX_RELATED_DIAGNOSTIC_FILES = 8;
const MAX_RESULT_JSON_BYTES = 160 * 1024;

type SectionStatus = "ok" | "error" | "unverified";

interface ImpactSection {
  status: SectionStatus;
  data?: unknown;
  error?: ToolError;
  verification?: string;
}

/**
 * Construct the composite around the primitive LSP adapters created by the
 * host. Keeping composition here preserves their timeout, validation and
 * provider-state behavior instead of creating a second bridge contract.
 */
export function changeImpactTool(
  workspaceRoot: string,
  lspTools: readonly ToolAdapter[],
): ToolAdapter {
  const byName = new Map(lspTools.map((tool) => [tool.spec.name, tool]));
  const dependencies = dependencyTool(workspaceRoot);

  return {
    spec: {
      name: "analyze_change",
      description:
        "Build a bounded read-only change-impact snapshot for one source file. Always reports lexical imports/importers, current LSP diagnostics and diagnostic snapshots for up to eight importer files. When line and character are supplied together it also reports definition, references, implementations, type definition and hover for that symbol. Use immediately before changing a public symbol and repeat after the edit to compare diagnostics and reference counts. This is evidence from the current snapshot, not a compiler guarantee; unavailable providers and truncated sections are stated explicitly.",
      parameters: {
        type: "object",
        required: ["file"],
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "Workspace-relative source file path.",
          },
          line: {
            type: "integer",
            minimum: 0,
            description:
              "Optional zero-based line of the symbol. Must be supplied together with character.",
          },
          character: {
            type: "integer",
            minimum: 0,
            description:
              "Optional zero-based UTF-16 character offset. Must be supplied together with line.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: HARD_MAX_RESULTS,
            description: `Maximum items kept per section (default ${DEFAULT_MAX_RESULTS}, hard cap ${HARD_MAX_RESULTS}).`,
          },
        },
      },
      readonly: true,
    },

    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const file = requireString(args, "file");
      const absolute = await resolveRealWithinWorkspace(workspaceRoot, file);
      if ((await statKind(absolute)) !== "file") {
        throw new ToolArgumentError("NOT_FOUND", `no source file at ${file}`);
      }
      const position = changePosition(args);
      const maxResults = boundedInteger(args.max_results, "max_results", 1, HARD_MAX_RESULTS) ??
        DEFAULT_MAX_RESULTS;
      const sourceHash = digest(await readFile(absolute));

      const requests: Array<{
        key: string;
        tool: ToolAdapter;
        args: Record<string, unknown>;
      }> = [
        {
          key: "dependencies",
          tool: dependencies,
          args: { file, include_importers: true },
        },
        {
          key: "diagnostics",
          tool: requiredTool(byName, "get_diagnostics"),
          args: { file, max_results: maxResults },
        },
      ];
      if (position) {
        for (const [key, name] of [
          ["definition", "get_definition"],
          ["references", "get_references"],
          ["implementations", "get_implementations"],
          ["typeDefinition", "get_type_definition"],
          ["hover", "get_hover"],
        ] as const) {
          requests.push({
            key,
            tool: requiredTool(byName, name),
            args: { file, ...position, max_results: maxResults },
          });
        }
      }

      const sectionPairs = await Promise.all(
        requests.map(async (request) => [
          request.key,
          await runVerifiedSection(request.tool, request.args, maxResults),
        ] as const),
      );
      const sections = Object.fromEntries(sectionPairs) as Record<string, ImpactSection>;
      const dependencyData = sectionRecord(sections.dependencies);
      const importerFiles = Array.isArray(dependencyData?.importedBy)
        ? dependencyData.importedBy.filter((value): value is string => typeof value === "string")
        : [];
      if (importerFiles.length > 0) {
        sections.relatedDiagnostics = await relatedDiagnosticsSection(
          requiredTool(byName, "get_diagnostics"),
          importerFiles,
          maxResults,
        );
      }
      const caveats = impactCaveats(sections);
      const result = {
        file: file.replaceAll("\\", "/"),
        sourceHash,
        ...(position ? { position } : {}),
        summary: impactSummary(sections),
        sections,
        caveats,
        resultTruncated: false,
      };
      const bounded = boundImpactResult(result);
      const verifiedSections = Object.entries(sections)
        .filter(([, section]) => section.status === "ok")
        .map(([key]) => key);
      return {
        observations: [observe("stdout", JSON.stringify(bounded))],
        changedPaths: [],
        verificationHint: { file, sourceHash, verifiedSections },
      };
    }),

    async verify(args, raw): Promise<Verification> {
      try {
        const file = requireString(args, "file");
        const absolute = await resolveRealWithinWorkspace(workspaceRoot, file);
        if ((await statKind(absolute)) !== "file") {
          return { status: "failure", details: `impact source is no longer a file: ${file}` };
        }
        const expected = raw.verificationHint?.sourceHash;
        const actual = digest(await readFile(absolute));
        if (typeof expected !== "string" || expected !== actual) {
          return {
            status: "failure",
            details: `impact source changed while the snapshot was being verified: ${file}`,
            evidence: `snapshot=${String(expected)} current=${actual}`,
          };
        }
        const verified = raw.verificationHint?.verifiedSections;
        if (!Array.isArray(verified) || !verified.includes("dependencies")) {
          return {
            status: "failure",
            details: "dependency impact did not provide verified evidence",
          };
        }
        const diagnosticCaveat = verified.includes("diagnostics")
          ? ""
          : "; LSP diagnostics were unavailable or unverified and are reported as a caveat";
        return {
          status: "success",
          details: `impact snapshot verified against the unchanged source file${diagnosticCaveat}`,
        };
      } catch (error) {
        return { status: "failure", details: String(error) };
      }
    },
  };
}

function requiredTool(tools: ReadonlyMap<string, ToolAdapter>, name: string): ToolAdapter {
  const tool = tools.get(name);
  if (!tool) throw new Error(`analyze_change requires the ${name} adapter`);
  return tool;
}

async function runVerifiedSection(
  tool: ToolAdapter,
  args: Record<string, unknown>,
  maxResults: number,
): Promise<ImpactSection> {
  const raw = await tool.execute(args);
  if (raw.error) return { status: "error", error: raw.error };
  const verification = await tool.verify(args, raw);
  if (verification.status !== "success") {
    return {
      status: "unverified",
      error: { code: "SECTION_UNVERIFIED", message: verification.details },
      verification: verification.details,
    };
  }
  const output = raw.observations.find((observation) => observation.source === "stdout");
  if (!output) {
    return {
      status: "unverified",
      error: { code: "SECTION_UNPARSEABLE", message: `${tool.spec.name} returned no data` },
      verification: verification.details,
    };
  }
  try {
    const parsed = JSON.parse(output.message) as unknown;
    return {
      status: "ok",
      data: limitSectionData(parsed, maxResults),
      verification: verification.details,
    };
  } catch {
    return {
      status: "unverified",
      error: {
        code: "SECTION_UNPARSEABLE",
        message: `${tool.spec.name} returned non-JSON data`,
      },
      verification: verification.details,
    };
  }
}

function limitSectionData(value: unknown, maxResults: number): unknown {
  if (!isRecord(value)) return value;
  const limited = { ...value };
  for (const key of ["items", "imports", "importedBy"]) {
    const items = limited[key];
    if (!Array.isArray(items)) continue;
    limited[key] = items.slice(0, maxResults);
    if (items.length > maxResults) limited.truncated = true;
  }
  return limited;
}

function impactSummary(sections: Record<string, ImpactSection>): Record<string, unknown> {
  const dependencyData = sectionRecord(sections.dependencies);
  const imports = Array.isArray(dependencyData?.imports) ? dependencyData.imports : [];
  const importedBy = Array.isArray(dependencyData?.importedBy) ? dependencyData.importedBy : [];
  const importKinds = { internal: 0, external: 0, unresolved: 0 };
  for (const item of imports) {
    if (!isRecord(item)) continue;
    if (item.kind === "internal") importKinds.internal += 1;
    if (item.kind === "external") importKinds.external += 1;
    if (item.kind === "unresolved") importKinds.unresolved += 1;
  }
  return {
    imports: importKinds,
    importersReturned: importedBy.length,
    diagnostics: sectionCount(sections.diagnostics),
    definitions: sectionCount(sections.definition),
    references: sectionCount(sections.references),
    implementations: sectionCount(sections.implementations),
    typeDefinitions: sectionCount(sections.typeDefinition),
    relatedDiagnostics: relatedDiagnosticSummary(sections.relatedDiagnostics),
    providerUnknown: Object.values(sections).some((section) =>
      sectionRecord(section)?.providerState === "unknown"),
    partial: Object.values(sections).some((section) =>
      section.status !== "ok" || sectionRecord(section)?.truncated === true),
  };
}

function impactCaveats(sections: Record<string, ImpactSection>): string[] {
  const caveats: string[] = [];
  for (const [name, section] of Object.entries(sections)) {
    if (section.status !== "ok") {
      caveats.push(`${name}: ${section.error?.code ?? section.status} — ${section.error?.message ?? "no verified result"}`);
      continue;
    }
    const data = sectionRecord(section);
    if (data?.providerState === "unknown") {
      caveats.push(`${name}: no language provider answered; emptiness is not proof of absence`);
    }
    if (data?.truncated === true || data?.truncatedImports === true || data?.truncatedImporters === true || data?.importersScanTruncated === true) {
      caveats.push(`${name}: result coverage is truncated`);
    }
    if (name === "relatedDiagnostics" && typeof data?.failed === "number" && data.failed > 0) {
      caveats.push(`${name}: ${data.failed} importer diagnostic snapshot(s) failed or were unverified`);
    }
  }
  caveats.push("The dependency graph is lexical and this snapshot is not a compiler guarantee.");
  return caveats;
}

async function relatedDiagnosticsSection(
  diagnostics: ToolAdapter,
  importerFiles: readonly string[],
  maxResults: number,
): Promise<ImpactSection> {
  const candidates = [...new Set(importerFiles)];
  const selected = candidates.slice(0, MAX_RELATED_DIAGNOSTIC_FILES);
  const files = await Promise.all(
    selected.map(async (file) => ({
      file,
      snapshot: await runVerifiedSection(
        diagnostics,
        { file, max_results: Math.min(maxResults, 20) },
        Math.min(maxResults, 20),
      ),
    })),
  );
  const verified = files.filter((file) => file.snapshot.status === "ok").length;
  return {
    status: "ok",
    data: {
      files,
      totalCandidates: candidates.length,
      scanned: selected.length,
      failed: files.length - verified,
      truncated: candidates.length > selected.length,
    },
    verification: `${verified}/${selected.length} importer diagnostic snapshot(s) verified`,
  };
}

function relatedDiagnosticSummary(section: ImpactSection | undefined): Record<string, number> | undefined {
  const data = sectionRecord(section);
  if (!Array.isArray(data?.files)) return undefined;
  let errors = 0;
  let warnings = 0;
  let unavailable = 0;
  for (const file of data.files) {
    if (!isRecord(file) || !isRecord(file.snapshot)) continue;
    const snapshot = file.snapshot as unknown as ImpactSection;
    if (snapshot.status !== "ok") {
      unavailable += 1;
      continue;
    }
    const diagnosticData = sectionRecord(snapshot);
    const items = Array.isArray(diagnosticData?.items) ? diagnosticData.items : [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item.severity === "error") errors += 1;
      if (item.severity === "warning") warnings += 1;
    }
  }
  return {
    filesScanned: data.files.length,
    errors,
    warnings,
    unavailable,
  };
}

function sectionRecord(section: ImpactSection | undefined): Record<string, unknown> | undefined {
  return section?.status === "ok" && isRecord(section.data) ? section.data : undefined;
}

function sectionCount(section: ImpactSection | undefined): number | undefined {
  const data = sectionRecord(section);
  return typeof data?.total === "number" ? data.total : undefined;
}

function changePosition(args: Record<string, unknown>): { line: number; character: number } | undefined {
  const line = boundedInteger(args.line, "line", 0, Number.MAX_SAFE_INTEGER);
  const character = boundedInteger(args.character, "character", 0, Number.MAX_SAFE_INTEGER);
  if ((line === undefined) !== (character === undefined)) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      'arguments "line" and "character" must be supplied together',
    );
  }
  return line === undefined || character === undefined ? undefined : { line, character };
}

function boundedInteger(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "${name}" must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return value as number;
}

function boundImpactResult<T extends { sections: Record<string, ImpactSection>; resultTruncated: boolean }>(
  result: T,
): T {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_RESULT_JSON_BYTES) return result;
  const compacted = {
    ...result,
    sections: Object.fromEntries(
      Object.entries(result.sections).map(([name, section]) => [
        name,
        section.status === "ok"
          ? { ...section, data: compactValue(section.data) }
          : section,
      ]),
    ),
    resultTruncated: true,
  } as T;
  if (Buffer.byteLength(JSON.stringify(compacted), "utf8") <= MAX_RESULT_JSON_BYTES) {
    return compacted;
  }
  return {
    ...compacted,
    sections: Object.fromEntries(
      Object.entries(compacted.sections).map(([name, section]) => [
        name,
        section.status === "ok"
          ? { status: "ok", verification: section.verification, data: { omittedForByteBudget: true } }
          : section,
      ]),
    ),
  } as T;
}

function compactValue(value: unknown): unknown {
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 5).map(compactValue);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactValue(item)]));
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
