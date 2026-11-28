#!/usr/bin/env node
/**
 * End-to-end smoke of the browser tools against a real Chrome or Edge and two
 * loopback pages (test/browser-e2e/pages.mjs). Outside `npm test` on purpose:
 * it needs a browser on the machine.
 *
 * Exit codes: 0 every assertion held; 1 an assertion failed; 2 NOT VERIFIED —
 * no browser was found, so nothing ran. Never green without having run
 * (FEATURES.md, "No gate can pass without having run").
 *
 *   npm run build && npm run smoke:browser
 *   LOCALHARNESS_BROWSER=/path/to/chrome npm run smoke:browser   # a specific binary
 *   LOCALHARNESS_BROWSER_HEADED=1 npm run smoke:browser          # watch it
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const DIST = join(ROOT, "packages", "tools-node", "dist");
const PASSWORD = "Fake-Smoke-Pass-2026";

if (!existsSync(join(DIST, "index.js"))) {
  console.error("smoke:browser: packages/tools-node/dist is missing; run npm run build first");
  process.exit(1);
}
const { findBrowser } = await import(pathToFileURL(join(DIST, "browser", "cdp", "launch.js")).href);
const { BrowserSessionManager, createBrowserTools } = await import(pathToFileURL(join(DIST, "index.js")).href);
const { startPages } = await import(pathToFileURL(join(HERE, "pages.mjs")).href);

let found;
try {
  found = findBrowser(process.env.LOCALHARNESS_BROWSER ? { executable: process.env.LOCALHARNESS_BROWSER } : {});
} catch (error) {
  console.log(`smoke:browser: NOT VERIFIED — ${error instanceof Error ? error.message : String(error)}`);
  console.log("smoke:browser: exit 2 (no browser on this machine; nothing was run)");
  process.exit(2);
}
console.log(`smoke:browser: using ${found.path}`);

// ---------------------------------------------------------------------------
// Child mode: launch, report the browser pid, wait to be killed.
if (process.argv[2] === "--child") {
  const workspace = process.argv[3];
  const url = process.argv[4];
  const manager = new BrowserSessionManager({ workspaceRoot: workspace, config: config(), locate: () => found });
  const tools = new Map(createBrowserTools(manager).map((tool) => [tool.spec.name, tool]));
  await tools.get("browser_open").execute({ url });
  const session = manager.active;
  process.stdout.write(`${JSON.stringify({ pid: session.launched.pid, profileDir: session.launched.profileDir })}\n`);
  setInterval(() => undefined, 1_000);
  await new Promise(() => undefined);
}

function config() {
  return {
    headless: process.env.LOCALHARNESS_BROWSER_HEADED !== "1",
    allowedOrigins: ["loopback"],
    allowLiteralPasswords: false,
    ignoreHttpsErrors: false,
    outputDir: "artifacts/browser",
    snapshotMaxChars: 6_000,
    settleMs: 300,
    settleMaxMs: 3_000,
    idleCloseMs: 600_000,
    extraInteractive: [],
  };
}

const results = [];
const measures = { snapshotBytes: [], actionBytes: [], actionMs: [] };
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytes = (text) => Buffer.byteLength(text, "utf8");

const root = await mkdtemp(join(tmpdir(), "localharness-browser-smoke-"));
const workspace = join(root, "workspace");
await mkdir(join(workspace, "docs"), { recursive: true });
const attachment = Buffer.from("%PDF-1.4\n% fake attachment for the smoke\n");
await writeFile(join(workspace, "docs", "allegato.pdf"), attachment);
await writeFile(join(root, "fuori.txt"), "outside the workspace");
process.env.E2E_PASSWORD = PASSWORD;
const pages = await startPages(PASSWORD);
const outputs = [];

const manager = new BrowserSessionManager({ workspaceRoot: workspace, config: config(), locate: () => found });
const tools = new Map(createBrowserTools(manager).map((tool) => [tool.spec.name, tool]));
async function call(name, args = {}, { action = false } = {}) {
  const started = Date.now();
  const raw = await tools.get(name).execute(args);
  const text = raw.observations.map((o) => o.message).join("\n");
  outputs.push(text);
  if (action && !raw.error) {
    measures.actionBytes.push(bytes(text));
    measures.actionMs.push(Date.now() - started);
  }
  if (name === "browser_snapshot" && !raw.error) measures.snapshotBytes.push(bytes(text));
  return { ...raw, text };
}
const refIn = (text, label) => {
  const line = text.split("\n").find((candidate) => candidate.includes(label));
  return line ? /\[(e\d+)\]/u.exec(line)?.[1] : undefined;
};

try {
  // Login on the SSO origin with a secret, redirected to the app with a token.
  const login = await call("browser_open", { url: `${pages.ssoOrigin}/login`, wait_ready_ms: 5_000 });
  check("open the login page", !login.error, login.text);
  let snap = await call("browser_snapshot");
  await call("browser_type", { ref: refIn(snap.text, '"Utente"'), text: "mario.rossi" }, { action: true });
  const typed = await call("browser_type", { ref: refIn(snap.text, '"Password"'), secret: "E2E_PASSWORD" }, { action: true });
  check("type the password by secret name", !typed.error && typed.text.includes("secret, value not shown"), typed.text);
  const submit = await call("browser_click", { ref: refIn(snap.text, '"Accedi"') }, { action: true });
  check("submit the login", !submit.error, submit.text);
  const landed = await call("browser_wait", { url: "/pratiche", check: "redirected to the app", timeout_ms: 10_000 });
  check("land on the app after the redirect", !landed.error, landed.text);
  check("the server saw the right password", pages.logins.at(-1)?.ok === true);

  // The 200-row table stays under the snapshot ceiling.
  snap = await call("browser_snapshot");
  check("snapshot under max_chars with the table summarized", bytes(snap.text) <= 6_000 && /200 rows/u.test(snap.text), `${bytes(snap.text)} B`);

  // A button covered for 1 s is clicked once the cover goes.
  const exported = await call("browser_click", { ref: refIn(snap.text, '"Esporta"') }, { action: true });
  check("click a button covered for 1 s", !exported.error && /Export avviato/u.test(exported.text), exported.text);

  // Dialog with an animated mask, combo with a delayed overlay.
  const opened = await call("browser_click", { ref: refIn(snap.text, '"Nuova pratica"') }, { action: true });
  check("open the dialog", !opened.error && /opened dialog "Nuova pratica"/u.test(opened.text), opened.text);
  snap = await call("browser_snapshot");
  const chosen = await call("browser_select", { ref: refIn(snap.text, "combobox"), option: "Urgente" }, { action: true });
  check("choose in a combo whose list appears after 150 ms", !chosen.error, chosen.text);

  // Upload: refused outside the workspace, accepted through the chooser.
  const outsideUpload = await call("browser_upload", { ref: refIn(snap.text, '"Scegli allegato"'), paths: ["../fuori.txt"] });
  check("refuse an upload from outside the workspace", outsideUpload.error?.code === "PATH_OUTSIDE_WORKSPACE", outsideUpload.text);
  const upload = await call("browser_upload", { ref: refIn(snap.text, '"Scegli allegato"'), paths: ["docs/allegato.pdf"] }, { action: true });
  check("upload a workspace file through the chooser", !upload.error, upload.text);

  const saved = await call("browser_click", { ref: refIn(snap.text, '"Salva"') }, { action: true });
  check("save waits for the 400 ms upload", !saved.error && /POST \/api\/upload 200/u.test(saved.text), saved.text);
  const late = await call("browser_wait", { request: "POST /api/upload", check: "upload accepted", timeout_ms: 1_000 });
  check("a wait called after the response still counts", !late.error, late.text);
  const toast = await call("browser_wait", { text: "Pratica salvata", check: "toast shown", timeout_ms: 5_000 });
  check("the toast appears", !toast.error, toast.text);
  const sha = createHash("sha256").update(attachment).digest("hex");
  check("the server received the same bytes (sha256)", pages.uploads.at(-1)?.sha256 === sha, JSON.stringify(pages.uploads));

  // The origin guard.
  const outside = await call("browser_open", { url: "https://www.example.com/" });
  check("refuse to open an origin outside the profile", outside.error?.code === "ORIGIN_NOT_ALLOWED", outside.text);
  const logs = await call("browser_logs", { kind: "network", since: "start" });
  check("block the external host name", /esterno\.invalid/u.test(logs.text), logs.text);
  check("block the literal public IP", /93\.184\.216\.34/u.test(logs.text), logs.text);

  // Report.
  const report = await call("browser_report", { title: "Nuova pratica con allegato", summary: "Login, pratica creata, allegato caricato.", verdict: "passed" });
  check("write the report", !report.error, report.text);
  const htmlPath = report.changedPaths?.[1] ? join(workspace, report.changedPaths[1].path) : undefined;
  const mdPath = report.changedPaths?.[0] ? join(workspace, report.changedPaths[0].path) : undefined;
  const html = htmlPath ? await readFile(htmlPath, "utf8") : "";
  const md = mdPath ? await readFile(mdPath, "utf8") : "";
  check("report.html under 8 MB", bytes(html) < 8 * 1024 * 1024, `${bytes(html)} B`);
  check("report.html loads nothing remote", html !== "" && !/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//iu.test(html));
  check("the password appears in no observation and no report", ![...outputs, html, md].some((text) => text.includes(PASSWORD)));

  // Close: no process, no profile left.
  const launched = manager.active?.launched;
  const pid = launched?.pid;
  const profileDir = launched?.profileDir;
  await call("browser_close");
  await sleep(500);
  check("no browser process after close", pid !== undefined && !alive(pid), String(pid));
  check("no profile folder after close", profileDir !== undefined && !existsSync(profileDir), profileDir);

  // The host killed outright: the browser must go with its pipe.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", workspace, `${pages.appOrigin}/pratiche`], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env },
  });
  const info = await new Promise((resolveInfo) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split("\n").find((candidate) => candidate.startsWith("{"));
      if (line) resolveInfo(JSON.parse(line));
    });
    setTimeout(() => resolveInfo(undefined), 30_000);
  });
  if (info?.pid) {
    child.kill("SIGKILL");
    let gone = false;
    for (let i = 0; i < 50 && !gone; i += 1) {
      await sleep(200);
      gone = !alive(info.pid);
    }
    check("the browser exits when the host is killed (SIGKILL)", gone, `pid ${info.pid}`);
    if (!gone) {
      // Our own child's browser, by pid: cleaned so the smoke leaves nothing behind.
      try {
        process.kill(info.pid, "SIGKILL");
      } catch {}
    }
    await rm(info.profileDir, { recursive: true, force: true }).catch(() => undefined);
  } else {
    child.kill("SIGKILL");
    check("the browser exits when the host is killed (SIGKILL)", false, "the child never reported a browser pid");
  }
} catch (error) {
  check("smoke ran to the end", false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  await manager.closeAll().catch(() => undefined);
  await pages.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
}

const avg = (list) => (list.length === 0 ? 0 : Math.round(list.reduce((a, b) => a + b, 0) / list.length));
console.log(
  `smoke:browser: measures — snapshot ${avg(measures.snapshotBytes)} B avg (max ${Math.max(0, ...measures.snapshotBytes)}), ` +
    `action result ${avg(measures.actionBytes)} B avg (max ${Math.max(0, ...measures.actionBytes)}), ` +
    `action ${avg(measures.actionMs)} ms avg`,
);
const failed = results.filter((result) => !result.ok);
console.log(`smoke:browser: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
