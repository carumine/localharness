#!/usr/bin/env node
/**
 * Gate: no known advisory in anything that ships.
 *
 * `npm audit` over the whole graph used to be the gate, and once it was red
 * for eighteen advisories, none of them in code a user
 * runs: all sat in the build, test and packaging toolchain, nine in the chain
 * under electron-builder with no compatible fix published. A gate that is red
 * for reasons nobody can act on stops being read, and then it protects
 * nothing — the next advisory in a shipped dependency would have arrived in a
 * run that was already failing.
 *
 * So the two questions are asked apart. What ships blocks: every production
 * dependency, plus the packages below that are declared as development
 * dependencies and embedded all the same. Everything else is reported in the
 * same run, by name and severity, and does not fail it.
 *
 * `npm audit --omit=dev` alone is not this gate: Electron is a devDependency
 * of the desktop app and the largest thing it ships.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Declared under devDependencies, present in a distributed artifact. */
export const SHIPPED_ALTHOUGH_DEV = ["electron"];

const SEVERITIES = ["critical", "high", "moderate", "low", "info"];

/**
 * Split one full audit report by what the production-only report also names.
 * Both arguments are `npm audit --json` documents (auditReportVersion 2).
 */
export function classify(fullReport, productionReport) {
  const production = new Set(Object.keys(productionReport.vulnerabilities ?? {}));
  const blocking = [];
  const reported = [];
  for (const entry of Object.values(fullReport.vulnerabilities ?? {})) {
    const ships = production.has(entry.name) || SHIPPED_ALTHOUGH_DEV.includes(entry.name);
    (ships ? blocking : reported).push(entry);
  }
  // A package only the production report names would mean the two runs saw
  // different graphs; it ships, so it blocks.
  for (const [name, entry] of Object.entries(productionReport.vulnerabilities ?? {})) {
    if (!blocking.some((item) => item.name === name)) blocking.push(entry);
  }
  const bySeverity = (a, b) =>
    SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.name.localeCompare(b.name);
  return { blocking: blocking.sort(bySeverity), reported: reported.sort(bySeverity) };
}

/** The advisories behind one entry, as "title (url)"; transitive causes by name. */
function causes(entry) {
  return (entry.via ?? []).map((via) =>
    typeof via === "string" ? `through ${via}` : `${via.title} (${via.url})`,
  );
}

function describe(entry) {
  const fix =
    entry.fixAvailable === true
      ? "a compatible fix is available: npm audit fix"
      : entry.fixAvailable
        ? `fixed only by ${entry.fixAvailable.name}@${entry.fixAvailable.version}` +
          (entry.fixAvailable.isSemVerMajor ? ", a breaking change" : "")
        : "no fix published";
  return [`  ${entry.severity.padEnd(8)} ${entry.name} ${entry.range}  [${fix}]`]
    .concat(causes(entry).map((line) => `             ${line}`))
    .join("\n");
}

/** npm's own JavaScript entry point: no shell, and the npm paired with this Node. */
function npmCommand(args) {
  const fromNpm = process.env.npm_execpath;
  const bundled = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const entryPoint =
    fromNpm && fromNpm.endsWith(".js") && existsSync(fromNpm)
      ? fromNpm
      : existsSync(bundled)
        ? bundled
        : undefined;
  return entryPoint
    ? { command: process.execPath, args: [entryPoint, ...args], shell: false }
    : { command: "npm", args, shell: process.platform === "win32" };
}

function audit(extra) {
  const { command, args, shell } = npmCommand(["audit", "--json", ...extra]);
  // npm exits non-zero when it finds anything: the report is what is read.
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell,
    maxBuffer: 64 * 1024 * 1024,
  });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = undefined;
  }
  // An audit that could not be read is a failure of the gate, never a pass:
  // a registry that did not answer has found nothing because it looked at nothing.
  if (!report || report.error || typeof report.vulnerabilities !== "object") {
    const reason = report?.error?.summary ?? result.stderr?.trim() ?? "no JSON report";
    console.error(`check-audit: npm audit ${extra.join(" ")} did not produce a report: ${reason}`);
    process.exit(2);
  }
  return report;
}

function main() {
  const { blocking, reported } = classify(audit([]), audit(["--omit=dev"]));
  if (reported.length > 0) {
    console.log(
      `check-audit: ${reported.length} advisory(ies) in development dependencies, reported and not blocking:`,
    );
    for (const entry of reported) console.log(describe(entry));
  }
  if (blocking.length > 0) {
    console.error(`check-audit: ${blocking.length} advisory(ies) in what ships:`);
    for (const entry of blocking) console.error(describe(entry));
    process.exit(1);
  }
  console.log(
    `check-audit: no advisory in shipped dependencies (production graph, plus ${SHIPPED_ALTHOUGH_DEV.join(", ")})`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
