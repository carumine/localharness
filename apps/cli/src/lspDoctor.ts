/**
 * `localharness --lsp-doctor`: start each language server of the profile once,
 * report what happened, and exit. 0 when every configured server started, 1
 * otherwise. No session, no model, nothing recorded.
 */

import type { LspConfig } from "@localharness/core";
import { probeLspServers, type LspProbeResult, type ProbeLspOptions } from "@localharness/tools-node";

export interface LspDoctorInput {
  profile: string;
  lsp: LspConfig | undefined;
  workspaceRoot: string;
  /** The profile's `tools.sshPolicy === "allow"`. */
  allowSsh: boolean;
}

export interface LspDoctorIo {
  stdout: { write(text: string): unknown };
  /** Injected in tests. */
  probe?: typeof probeLspServers;
  probeOptions?: ProbeLspOptions;
}

const yesNo = (value: boolean): string => (value ? "yes" : "no");

/** The report of one server, as printed. */
export function formatLspProbe(result: LspProbeResult): string {
  const lines = [`${result.server}  ${result.command}`];
  lines.push(`  found:        ${result.found ? `yes (${result.executable})` : "no"}`);
  lines.push(
    `  started:      ${result.started ? `yes, initialize in ${result.initializeMs} ms${result.serverInfo ? ` (${result.serverInfo})` : ""}` : "no"}`,
  );
  if (result.started) {
    lines.push(`  shutdown:     ${yesNo(result.shutdown)}`);
    lines.push(`  capabilities: ${result.capabilities.length > 0 ? result.capabilities.join(", ") : "none of the main ones"}`);
  }
  lines.push(`  extensions:   ${result.extensions.join(" ")}`);
  if (result.error) lines.push(`  error:        ${result.error}`);
  return lines.join("\n");
}

export async function runLspDoctor(input: LspDoctorInput, io: LspDoctorIo): Promise<number> {
  const servers = Object.keys(input.lsp?.servers ?? {});
  if (servers.length === 0) {
    io.stdout.write(
      `LSP doctor: profile "${input.profile}" configures no language server (lsp.servers is empty). Nothing to check.\n`,
    );
    return 0;
  }
  io.stdout.write(
    `LSP doctor: ${servers.length} server${servers.length === 1 ? "" : "s"} of profile "${input.profile}", workspace ${input.workspaceRoot}\n\n`,
  );
  const probe = io.probe ?? probeLspServers;
  const results = await probe(input.lsp, input.workspaceRoot, { allowSsh: input.allowSsh, ...io.probeOptions });
  io.stdout.write(`${results.map(formatLspProbe).join("\n\n")}\n\n`);
  const started = results.filter((result) => result.started).length;
  io.stdout.write(`${started} of ${results.length} started.\n`);
  return started === results.length ? 0 : 1;
}
