import type {
  ChangeDiagnostic,
  ToolCallRequest,
  ToolOutcome,
  ToolSpec,
} from "@localharness/protocol";

/** Snapshot returned by a host language provider for one workspace file. */
export interface DiagnosticSnapshot {
  state: "available" | "unknown" | "unavailable";
  diagnostics: Omit<ChangeDiagnostic, "file" | "severity">[];
  detail?: string;
}

export type DiagnosticReader = (file: string) => Promise<DiagnosticSnapshot>;

export interface SelfCorrectionConfig {
  enabled: boolean;
  /** Give asynchronous language providers time to publish post-write state. */
  settleMs: number;
  /** Maximum corrective prompts injected during one human turn. */
  maxAttempts: number;
  /** Global bound across all files for one check. */
  maxDiagnostics: number;
}

export interface SelfCorrectionResult {
  status: "clean" | "errors" | "unavailable" | "skipped";
  files: string[];
  diagnostics: ChangeDiagnostic[];
  detail: string;
  attempt?: number;
  maxAttempts: number;
  message?: string;
}

interface FileBaseline {
  state: DiagnosticSnapshot["state"];
  signatures: Set<string>;
}

export interface SelfCorrectionPreparation {
  baselines: Map<string, FileBaseline>;
  candidateFiles: string[];
}

const MUTATING_FILE_TOOLS = new Set([
  "edit_file",
  "write_file",
  "delete_file",
  "rename_symbol",
]);

/**
 * Compare diagnostics before and after verified mutations. Core owns the
 * bounded correction budget; the concrete LSP/DAP/IDE integration is an
 * injected reader, keeping this package host-neutral and straightforward to
 * exercise with deterministic tests.
 */
export class LspSelfCorrection {
  private prompts = 0;

  constructor(
    private readonly readDiagnostics: DiagnosticReader,
    private readonly config: SelfCorrectionConfig,
  ) {}

  beginTurn(): void {
    this.prompts = 0;
  }

  async prepare(
    request: ToolCallRequest,
    spec: ToolSpec,
  ): Promise<SelfCorrectionPreparation | undefined> {
    if (!this.config.enabled || spec.readonly || !MUTATING_FILE_TOOLS.has(request.name)) {
      return undefined;
    }
    const candidateFiles = candidatePaths(request);
    if (candidateFiles.length === 0) {
      return { baselines: new Map(), candidateFiles };
    }
    const entries = await Promise.all(
      candidateFiles.map(async (file): Promise<[string, FileBaseline]> => {
        const snapshot = await safelyRead(this.readDiagnostics, file);
        return [
          file,
          {
            state: snapshot.state,
            signatures: new Set(snapshot.diagnostics.map(diagnosticSignature)),
          },
        ];
      }),
    );
    return { baselines: new Map(entries), candidateFiles };
  }

  async inspect(
    request: ToolCallRequest,
    spec: ToolSpec,
    outcome: ToolOutcome,
    prepared: SelfCorrectionPreparation | undefined,
  ): Promise<SelfCorrectionResult | undefined> {
    if (!this.config.enabled || spec.readonly || !MUTATING_FILE_TOOLS.has(request.name)) {
      return undefined;
    }
    if (outcome.status !== "succeeded") {
      // A rejected/cancelled mutation never reached the post-edit phase. Do
      // not emit a change_diagnostics event for it: hosts render that event as
      // LSP feedback, which made an INVALID_CONTEXT patch failure look like a
      // language-server error even though no post-write diagnostic read ran.
      return undefined;
    }
    const files = changedSourceFiles(outcome);
    if (files.length === 0) {
      return result("skipped", [], [], "mutation changed no analyzable file", this.config.maxAttempts);
    }
    if (this.config.settleMs > 0) await delay(this.config.settleMs);

    const findings: ChangeDiagnostic[] = [];
    const unavailable: string[] = [];
    let comparableFiles = 0;
    for (const file of files) {
      const baseline = prepared?.baselines.get(file);
      const created = outcome.changedPaths.some(
        (change) => change.path === file && change.operation === "create",
      );
      // A created file has an implicit empty baseline. Other paths introduced
      // by a provider-wide rename cannot honestly be called regressions when
      // they were not known before execution, so report them as unavailable.
      if (!baseline && !created) {
        unavailable.push(`${file} (no pre-change baseline)`);
        continue;
      }
      if (baseline && baseline.state !== "available" && !created) {
        unavailable.push(`${file} (baseline ${baseline.state})`);
        continue;
      }
      const snapshot = await safelyRead(this.readDiagnostics, file);
      if (snapshot.state !== "available") {
        unavailable.push(`${file} (${snapshot.state})`);
        continue;
      }
      comparableFiles += 1;
      const previous = created ? new Set<string>() : (baseline?.signatures ?? new Set<string>());
      for (const diagnostic of snapshot.diagnostics) {
        if (previous.has(diagnosticSignature(diagnostic))) continue;
        findings.push({ file, severity: "error", ...diagnostic });
        if (findings.length >= this.config.maxDiagnostics) break;
      }
      if (findings.length >= this.config.maxDiagnostics) break;
    }

    if (findings.length > 0) {
      this.prompts += 1;
      const correctionAllowed = this.prompts <= this.config.maxAttempts;
      const attempt = Math.min(this.prompts, this.config.maxAttempts + 1);
      const message = correctionAllowed
        ? correctionMessage(findings, this.prompts, this.config.maxAttempts)
        : exhaustedMessage(findings, this.config.maxAttempts);
      return {
        status: "errors",
        files,
        diagnostics: findings,
        detail: `${findings.length} new error diagnostic(s) after ${request.name}`,
        attempt,
        maxAttempts: this.config.maxAttempts,
        message,
      };
    }
    if (comparableFiles === 0) {
      return result(
        "unavailable",
        files,
        [],
        `diagnostics unavailable: ${unavailable.join(", ")}`,
        this.config.maxAttempts,
      );
    }
    const suffix = unavailable.length > 0 ? `; not compared: ${unavailable.join(", ")}` : "";
    return result(
      "clean",
      files,
      [],
      `no new error diagnostics in ${comparableFiles} file(s)${suffix}`,
      this.config.maxAttempts,
    );
  }
}

async function safelyRead(
  reader: DiagnosticReader,
  file: string,
): Promise<DiagnosticSnapshot> {
  try {
    return await reader(file);
  } catch (error) {
    return { state: "unavailable", diagnostics: [], detail: String(error) };
  }
}

function result(
  status: SelfCorrectionResult["status"],
  files: string[],
  diagnostics: ChangeDiagnostic[],
  detail: string,
  maxAttempts: number,
): SelfCorrectionResult {
  return { status, files, diagnostics, detail, maxAttempts };
}

function candidatePaths(request: ToolCallRequest): string[] {
  const values: unknown[] = [request.arguments.path ?? request.arguments.file];
  return [...new Set(values.filter((value): value is string => typeof value === "string"))];
}

function changedSourceFiles(outcome: Extract<ToolOutcome, { status: "succeeded" }>): string[] {
  return [
    ...new Set(
      outcome.changedPaths
        .filter((change) => change.expectedKind === "file" && change.operation !== "delete")
        .map((change) => change.path),
    ),
  ];
}

function diagnosticSignature(
  diagnostic: Omit<ChangeDiagnostic, "file" | "severity">,
): string {
  return JSON.stringify([
    diagnostic.message,
    diagnostic.range.start.line,
    diagnostic.range.start.character,
    diagnostic.range.end.line,
    diagnostic.range.end.character,
    diagnostic.source ?? "",
    diagnostic.code ?? "",
  ]);
}

function correctionMessage(
  diagnostics: readonly ChangeDiagnostic[],
  attempt: number,
  maxAttempts: number,
): string {
  return [
    "<host-lsp-error>",
    `Automatic correction ${attempt}/${maxAttempts}: the verified mutation introduced new language-server errors.`,
    ...diagnostics.map(formatDiagnostic),
    "Inspect the affected code and correct these errors now. All fixes still require the normal tool policy, verification and review.",
    "</host-lsp-error>",
  ].join("\n");
}

function exhaustedMessage(
  diagnostics: readonly ChangeDiagnostic[],
  maxAttempts: number,
): string {
  return [
    "<host-lsp-error>",
    `The automatic LSP correction budget (${maxAttempts}) is exhausted and new errors remain.`,
    ...diagnostics.map(formatDiagnostic),
    "Do not start another correction solely because of this event. Report the concrete remaining errors to the user unless another independently required step resolves them.",
    "</host-lsp-error>",
  ].join("\n");
}

function formatDiagnostic(diagnostic: ChangeDiagnostic): string {
  const line = diagnostic.range.start.line + 1;
  const character = diagnostic.range.start.character + 1;
  const code = diagnostic.code === undefined ? "" : ` [${diagnostic.code}]`;
  return `- ${diagnostic.file}:${line}:${character}${code} ${diagnostic.message}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
