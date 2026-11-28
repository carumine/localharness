import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, SHIPPED_ALTHOUGH_DEV } from "../../scripts/check-audit.mjs";

const entry = (name, severity = "high") => ({
  name,
  severity,
  range: "*",
  via: [{ title: `${name} advisory`, url: `https://example.test/${name}` }],
  fixAvailable: false,
});
const report = (...entries) => ({
  auditReportVersion: 2,
  vulnerabilities: Object.fromEntries(entries.map((item) => [item.name, item])),
});

// Eighteen advisories, all in the toolchain, once left a gate that was red
// for every push whatever the push contained.
test("an advisory only the full graph names is reported, not blocking", () => {
  const { blocking, reported } = classify(
    report(entry("http-cache-semantics"), entry("undici")),
    report(),
  );
  assert.deepEqual(blocking, []);
  assert.deepEqual(reported.map((item) => item.name), ["http-cache-semantics", "undici"]);
});

test("an advisory in a production dependency blocks", () => {
  const { blocking, reported } = classify(
    report(entry("yaml"), entry("vitest", "moderate")),
    report(entry("yaml")),
  );
  assert.deepEqual(blocking.map((item) => item.name), ["yaml"]);
  assert.deepEqual(reported.map((item) => item.name), ["vitest"]);
});

// `npm audit --omit=dev` does not see it: Electron is a devDependency of the
// desktop app, and it is what the desktop app is made of.
test("Electron blocks although it is declared as a development dependency", () => {
  assert.ok(SHIPPED_ALTHOUGH_DEV.includes("electron"));
  const { blocking, reported } = classify(report(entry("electron"), entry("got")), report());
  assert.deepEqual(blocking.map((item) => item.name), ["electron"]);
  assert.deepEqual(reported.map((item) => item.name), ["got"]);
});

test("a package only the production report names still blocks", () => {
  const { blocking } = classify(report(), report(entry("ws", "critical")));
  assert.deepEqual(blocking.map((item) => item.name), ["ws"]);
});

test("orders by severity, then by name", () => {
  const { reported } = classify(
    report(entry("b", "moderate"), entry("z", "critical"), entry("a", "moderate"), entry("m", "high")),
    report(),
  );
  assert.deepEqual(reported.map((item) => item.name), ["z", "m", "a", "b"]);
});
