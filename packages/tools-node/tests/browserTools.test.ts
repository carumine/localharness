/**
 * The browser tools against the scripted CDP browser: origins refused before
 * launch, the two guard layers, covered clicks, settling, the click/wait race,
 * secrets that never come back, uploads confined to the workspace, Stop that
 * leaves the browser open, and the lifecycle (close, idle, crash).
 */

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserConfig } from "@localharness/core";
import type { RawExecution, ToolAdapter } from "@localharness/protocol";
import { BrowserSessionManager } from "../src/browser/session.js";
import { SecretStore } from "../src/browser/secrets.js";
import { createBrowserTools } from "../src/browser/tools.js";
import { el, ScriptedCdpBrowser, type FakeNode, type FakePage } from "./fixtures/scriptedCdpBrowser.js";

const APP = "http://localhost:4200/cases";
const PASSWORD = "Fake-Pass-4242";

const baseConfig = (overrides: Partial<BrowserConfig> = {}): BrowserConfig => ({
  headless: true,
  allowedOrigins: ["loopback"],
  allowLiteralPasswords: false,
  ignoreHttpsErrors: false,
  outputDir: "artifacts/browser",
  snapshotMaxChars: 6_000,
  settleMs: 60,
  settleMaxMs: 1_500,
  idleCloseMs: 600_000,
  extraInteractive: [],
  ...overrides,
});

function casesPage(): FakePage {
  const root: FakeNode = { id: 1, role: "RootWebArea", name: "Cases", children: [] };
  const add = (node: FakeNode) => {
    root.children!.push(node);
    return node;
  };
  add(el(2, "heading", "Cases", { props: { level: 1 } }));
  add(
    el(3, "button", "New case", {
      onClick: (browser) => {
        add(el(30, "dialog", "New case", { props: { modal: false }, children: [el(31, "textbox", "Code", { tag: "input" })] }));
        void browser.request("GET", "http://localhost:4200/api/types", { delayMs: 50 });
      },
    }),
  );
  add(el(4, "textbox", "Search", { tag: "input", value: "" }));
  add(
    el(5, "button", "Covered", {
      coveredUntil: Date.now() + 500,
      onClick: () => {
        add(el(50, "status", "covered clicked"));
      },
    }),
  );
  add(el(6, "button", "Always covered", { coveredUntil: Number.MAX_SAFE_INTEGER, coverDescription: "div.p-dialog-mask" }));
  add(el(7, "textbox", "Password", { tag: "input", type: "password", value: "", supplement: "password" }));
  add(
    el(8, "button", "Login", {
      onClick: (browser) => {
        const typed = browser.find(7)?.value ?? "";
        add(el(80, "alert", `Welcome, your session key is ${typed}`));
        browser.consoleError(`login debug: password=${typed}`);
      },
    }),
  );
  add(el(9, "textbox", "", { tag: "input", type: "file", axHidden: true, supplement: "file", label: "Attachment", box: undefined }));
  add(el(10, "button", "Upload", { opensChooserFor: 9 }));
  add(el(11, "combobox", "Type", { tag: "select", options: ["Ordinary", "Urgent"], selected: ["Ordinary"] }));
  add(
    el(12, "button", "Save", {
      onClick: (browser) => {
        void browser.request("POST", "http://localhost:4200/api/upload", { status: 201, delayMs: 400 });
        setTimeout(() => add(el(120, "status", "Saved")), 380);
      },
    }),
  );
  add(el(13, "textbox", "Notes", { tag: "textarea", value: "" }));
  // A PrimeNG MultiSelect: the combobox is a clipped input with no box, the click goes to its visible container.
  add(
    el(15, "generic", "", {
      box: { x: 10, y: 450, width: 200, height: 30 },
      onClick: () => {
        add(el(150, "status", "categories opened"));
      },
      children: [el(14, "combobox", "Categories", { tag: "input", box: undefined, visibleContainer: 15 })],
    }),
  );
  return {
    title: "Cases",
    root,
    requests: [
      { url: "http://esterno.invalid/track.js", type: "Script" },
      { url: "http://93.184.216.34/pixel.gif", type: "Image" },
      { url: "http://localhost:4200/api/cases" },
    ],
  };
}

let workspace: string;
let outside: string;
let fake: ScriptedCdpBrowser;
let manager: BrowserSessionManager;
let tools: Map<string, ToolAdapter>;

function setup(config: BrowserConfig = baseConfig()) {
  fake = new ScriptedCdpBrowser().route(APP, casesPage);
  manager = new BrowserSessionManager({
    workspaceRoot: workspace,
    config,
    secrets: SecretStore.fromEntries([["E2E_PASSWORD", PASSWORD]]),
    locate: () => ({ path: "/fake/chrome", tried: [] }),
    launch: fake.launch,
  });
  tools = new Map(createBrowserTools(manager, { secretNames: ["E2E_PASSWORD"] }).map((tool) => [tool.spec.name, tool]));
}

async function call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<RawExecution & { text: string }> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const raw = await tool.execute(args, signal ? { signal } : undefined);
  return { ...raw, text: raw.observations.map((o) => o.message).join("\n") };
}

async function refOf(label: string): Promise<string> {
  const snap = await call("browser_snapshot");
  const line = snap.text.split("\n").find((candidate) => candidate.includes(label));
  const ref = line && /\[(e\d+)\]/u.exec(line)?.[1];
  if (!ref) throw new Error(`no ref for ${label} in\n${snap.text}`);
  return ref;
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "lh-browser-ws-"));
  outside = await mkdtemp(join(tmpdir(), "lh-browser-out-"));
  setup();
});

afterEach(async () => {
  await manager.closeAll();
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("browser_open", () => {
  it("refuses an origin outside the profile before launching anything", async () => {
    const result = await call("browser_open", { url: "https://www.example.com/" });
    expect(result.error?.code).toBe("ORIGIN_NOT_ALLOWED");
    expect(result.text).toMatch(/browser\.allowedOrigins/);
    expect((await call("browser_open", { url: "file:///etc/passwd" })).error?.code).toBe("ORIGIN_NOT_ALLOWED");
    expect(fake.launches).toBe(0);
  });

  it("opens the page, reports counts and blocks the two outside requests", async () => {
    const result = await call("browser_open", { url: APP });
    expect(result.error).toBeUndefined();
    expect(result.text).toContain(`opened: ${APP} | HTTP 200 | title "Cases"`);
    expect(result.text).toMatch(/page: 1 headings, \d+ fields, \d+ buttons/);
    expect(result.text).toContain("blocked (outside the allowed origins): GET http://esterno.invalid/track.js; GET http://93.184.216.34/pixel.gif");
    expect(fake.blockedSeen.sort()).toEqual(["http://93.184.216.34/pixel.gif", "http://esterno.invalid/track.js"]);
    expect(result.text.length).toBeLessThanOrEqual(1_500);
    expect(await tools.get("browser_open")!.verify({ url: APP }, result)).toMatchObject({ status: "success" });
    expect(fake.launches).toBe(1);
    // A second open navigates the same tab.
    await call("browser_open", { url: APP });
    expect(fake.launches).toBe(1);
  });

  it("retries a refused connection while the app starts", async () => {
    fake.refuse.set(APP, 2);
    const result = await call("browser_open", { url: APP, wait_ready_ms: 5_000 });
    expect(result.error).toBeUndefined();
    expect(result.text).toContain("refused 2 times");
    fake.refuse.set(APP, 5);
    const failed = await call("browser_open", { url: APP, wait_ready_ms: 0 });
    expect(failed.error?.code).toBe("NAVIGATION_FAILED");
    expect(failed.text).toMatch(/nothing answers there yet/);
  });

  it("answers NO_SESSION to an action before any open", async () => {
    expect((await call("browser_snapshot")).error?.code).toBe("NO_SESSION");
    expect((await call("browser_click", { ref: "e1" })).error?.code).toBe("NO_SESSION");
  });
});

describe("browser actions", () => {
  beforeEach(async () => {
    await call("browser_open", { url: APP });
  });

  it("shows the page with refs, the hidden file input, never the password value", async () => {
    const snap = await call("browser_snapshot");
    expect(snap.text).toMatch(/^page: Cases \| http:\/\/localhost:4200\/cases \| snapshot 1 \|/u);
    expect(snap.text).toMatch(/button "New case" \[e\d+\]/);
    expect(snap.text).toMatch(/file "Attachment" \[e\d+\] hidden/);
    expect(snap.text).toMatch(/textbox "Password" \[e\d+\] password empty/);
  });

  it("clicks, then reports what changed and the request it caused", async () => {
    const result = await call("browser_click", { ref: await refOf('"New case"') });
    expect(result.error).toBeUndefined();
    const lines = result.text.split("\n");
    expect(lines[0]).toMatch(/^ok: click on button "New case" \[e\d+\]$/);
    expect(lines[1]).toMatch(/^changed: opened dialog "New case" \[e\d+\]; appeared textbox "Code" \[e\d+\]$/);
    expect(lines[2]).toMatch(/^network: GET \/api\/types 200 \(\d+ ms\)$/u);
    expect(lines).toContain("console: 0 errors");
    expect(result.text.length).toBeLessThanOrEqual(1_200);
  });

  it("waits for a covering overlay to go, and says COVERED when it never does", async () => {
    const ok = await call("browser_click", { ref: await refOf('"Covered"') });
    expect(ok.error).toBeUndefined();
    expect(ok.text).toMatch(/waited \d+ ms until it was clickable/);
    expect(ok.text).toContain('appeared status "covered clicked"');
    const covered = await call("browser_click", { ref: await refOf('"Always covered"') });
    expect(covered.error?.code).toBe("COVERED");
    expect(covered.text).toContain("covered by div.p-dialog-mask");
  }, 10_000);

  it("settles on the slow request, and a wait called after the response still counts", async () => {
    const result = await call("browser_click", { ref: await refOf('"Save"') });
    expect(result.text).toMatch(/network: POST \/api\/upload 201 \(\d+ ms\)/);
    expect(result.text).toContain('appeared status "Saved"');
    const waited = await call("browser_wait", { request: "POST /api/upload", status: "201", check: "upload stored", timeout_ms: 100 });
    expect(waited.error).toBeUndefined();
    expect(waited.text).toMatch(/^ok: request POST \/api\/upload 201 after \d+ ms/);
    expect(waited.text).toContain('check "upload stored" passed');
    const missing = await call("browser_wait", { text: "Never there", timeout_ms: 150, check: "never" });
    expect(missing.error?.code).toBe("TIMEOUT");
    expect(missing.text).toMatch(/Instead: url/);
    const checks = manager.active!.journal.all().filter((step) => step.check).map((step) => step.check);
    expect(checks).toEqual([{ label: "upload stored", passed: true }, { label: "never", passed: false }]);
  });

  it("types a secret by name: the value is typed, never returned, masked where the page echoes it", async () => {
    const typed = await call("browser_type", { ref: await refOf('"Password"'), secret: "E2E_PASSWORD" });
    expect(typed.error).toBeUndefined();
    expect(typed.text).toContain("typed secret E2E_PASSWORD into textbox \"Password\"");
    expect(typed.text).toContain(`read back: ${PASSWORD.length} characters (secret, value not shown)`);
    expect(fake.find(7)?.value).toBe(PASSWORD);
    const login = await call("browser_click", { ref: await refOf('"Login"') });
    const snap = await call("browser_snapshot");
    const logs = await call("browser_logs", { since: "start" });
    for (const text of [typed.text, login.text, snap.text, logs.text]) {
      expect(text).not.toContain(PASSWORD);
    }
    expect(snap.text).toContain("[secret:E2E_PASSWORD]");
    expect(logs.text).toMatch(/password=(<redacted>|\[secret:E2E_PASSWORD\])/u);
    expect(JSON.stringify(manager.active!.journal.all())).not.toContain(PASSWORD);
  });

  it("refuses literal text in a password field and unknown secret names", async () => {
    const ref = await refOf('"Password"');
    const literal = await call("browser_type", { ref, text: "hunter2-literal" });
    expect(literal.error?.code).toBe("PASSWORD_AS_TEXT");
    expect(fake.find(7)?.value).toBe("");
    const unknown = await call("browser_type", { ref, secret: "E2E_NOPE" });
    expect(unknown.error?.code).toBe("UNKNOWN_SECRET");
    expect(unknown.text).toContain("E2E_PASSWORD");
    expect((await call("browser_type", { ref, text: "a", key: "Enter" })).error?.code).toBe("INVALID_ARGS");
  });

  it("types text, reads it back and replaces the old content", async () => {
    const ref = await refOf('"Notes"');
    await call("browser_type", { ref, text: "first" });
    const second = await call("browser_type", { ref, text: "second", slowly: true });
    expect(second.text).toContain('read back: "second"');
    expect(fake.find(13)?.value).toBe("second");
  });

  it("selects a native option by label, and lists the options when one is missing", async () => {
    const ref = await refOf('"Type"');
    const ok = await call("browser_select", { ref, option: "Urgent" });
    expect(ok.error).toBeUndefined();
    expect(ok.text).toContain("read back: Urgent");
    const missing = await call("browser_select", { ref, option: "Weekly" });
    expect(missing.error?.code).toBe("OPTION_NOT_FOUND");
    expect(missing.text).toContain("available: Ordinary | Urgent");
  });

  it("uploads workspace files only, to a hidden input or through the chooser", async () => {
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "docs", "a.pdf"), "%PDF-1.4 fake");
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(join(outside, "secret.txt"), join(workspace, "docs", "link.txt"));
    const input = await refOf('"Attachment"');
    expect((await call("browser_upload", { ref: input, paths: ["../outside.txt"] })).error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect((await call("browser_upload", { ref: input, paths: ["docs/link.txt"] })).error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect((await call("browser_upload", { ref: input, paths: ["docs"] })).error?.code).toBe("NOT_A_FILE");
    const direct = await call("browser_upload", { ref: input, paths: ["docs/a.pdf"] });
    expect(direct.error).toBeUndefined();
    expect(direct.text).toContain("read back: input.files.length = 1");
    expect(fake.find(9)?.files).toEqual(["a.pdf"]);
    fake.find(9)!.files = [];
    const chooser = await call("browser_upload", { ref: await refOf('"Upload"'), paths: ["docs/a.pdf"] });
    expect(chooser.error).toBeUndefined();
    expect(chooser.text).toContain("through its file chooser");
  });

  it("types all but the last character as text and the last as a key press, for widgets that wait for a keydown", async () => {
    await call("browser_type", { ref: await refOf('"Notes"'), text: "15/12/2026" });
    const sent = fake.commands.filter((command) => command.method === "Input.insertText" || command.method === "Input.dispatchKeyEvent");
    expect(sent.slice(-3).map((command) => [command.method, command.params.text ?? "", command.params.type ?? ""])).toEqual([
      ["Input.insertText", "15/12/202", ""],
      ["Input.dispatchKeyEvent", "6", "keyDown"],
      ["Input.dispatchKeyEvent", "", "keyUp"],
    ]);
    expect(fake.find(13)?.value).toBe("15/12/2026");
  });

  it("clicks a visually hidden control through its visible container", async () => {
    const clicked = await call("browser_click", { ref: await refOf('"Categories"') });
    expect(clicked.error).toBeUndefined();
    expect(clicked.text).toContain('appeared status "categories opened"');
  });

  it("hit-tests in document coordinates when the page is scrolled", async () => {
    fake.scroll = { x: 0, y: 300 };
    const clicked = await call("browser_click", { ref: await refOf('"New case"') });
    expect(clicked.error).toBeUndefined();
    expect(clicked.text).toContain('opened dialog "New case"');
  });

  it("counts the files seen on change when the page empties the input afterwards", async () => {
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "docs", "a.pdf"), "%PDF-1.4 fake");
    fake.find(9)!.resetsOnChange = true;
    const chooser = await call("browser_upload", { ref: await refOf('"Upload"'), paths: ["docs/a.pdf"] });
    expect(chooser.error).toBeUndefined();
    expect(chooser.text).toContain("read back: 1 file on the change event; the page emptied the input afterwards");
    expect(fake.find(9)?.files).toEqual([]);
  });

  it("finds a re-created element again by role and name", async () => {
    const ref = await refOf('"Search"');
    const old = fake.find(4)!;
    old.detached = true;
    fake.page.root.children!.push(el(44, "textbox", "Search", { tag: "input", value: "" }));
    const typed = await call("browser_type", { ref, text: "abc" });
    expect(typed.error).toBeUndefined();
    expect(typed.text).toContain(`note: ${ref} was re-created by the page and found again`);
    expect(fake.find(44)?.value).toBe("abc");
  });

  it("stops the action on abort and leaves the browser open", async () => {
    const controller = new AbortController();
    const pending = call("browser_click", { ref: await refOf('"Save"') }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    expect(result.error?.code).toBe("CANCELLED");
    expect(manager.active).toBeDefined();
    expect(fake.closed).toBe(0);
    expect((await call("browser_snapshot")).error).toBeUndefined();
  });

  it("saves a screenshot in the session folder and verifies it on disk", async () => {
    const shot = await call("browser_screenshot", { name: "Cases list" });
    expect(shot.error).toBeUndefined();
    expect(shot.text).toMatch(/^saved artifacts\/browser\/\d{8}-\d{4}-localhost-4200-cases\/01-cases-list\.png \(1366x900, \d+ bytes\)$/u);
    expect(shot.changedPaths[0]).toMatchObject({ expectedKind: "file", operation: "create" });
    expect(await tools.get("browser_screenshot")!.verify({}, shot)).toMatchObject({ status: "success" });
    const png = await readFile(join(workspace, shot.changedPaths[0]!.path));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  });

  it("tells once at the end of a turn that the session has no report", async () => {
    await call("browser_click", { ref: await refOf('"New case"') });
    const open = tools.get("browser_open")!;
    expect(open.pendingNotice?.()).toMatch(/still open .* no report: call browser_report, then browser_close/);
    expect(open.pendingNotice?.()).toBeUndefined();
  });
});

describe("lifecycle", () => {
  it("closes on browser_close and on closeAll, and removes the session", async () => {
    await call("browser_open", { url: APP });
    const closed = await call("browser_close");
    expect(closed.text).toMatch(/^closed after \d+ s, 1 steps; no report was written$/u);
    expect(fake.closed).toBe(1);
    expect(manager.active).toBeUndefined();
    await call("browser_open", { url: APP });
    await manager.closeAll();
    expect(fake.closed).toBe(2);
    expect(manager.active).toBeUndefined();
  });

  it("closes after the idle time and says so on the next call", async () => {
    await manager.closeAll();
    setup(baseConfig({ idleCloseMs: 50 }));
    await call("browser_open", { url: APP });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.closed).toBe(1);
    const after = await call("browser_snapshot");
    expect(after.error?.code).toBe("NO_SESSION");
    expect(after.text).toMatch(/closed after 0 minutes without a browser call/);
  });

  it("starts a new browser when the old process died", async () => {
    await call("browser_open", { url: APP });
    fake.crash();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reopened = await call("browser_open", { url: APP });
    expect(reopened.error).toBeUndefined();
    expect(fake.launches).toBe(2);
    expect(reopened.text).toContain("the browser process had exited");
  });
});

describe("measurements on the scripted page", () => {
  it("keeps a snapshot and an action result small", async () => {
    await call("browser_open", { url: APP });
    const snap = await call("browser_snapshot");
    const started = Date.now();
    const action = await call("browser_click", { ref: await refOf('"New case"') });
    const ms = Date.now() - started;
    const bytes = (text: string) => Buffer.byteLength(text, "utf8");
    // Printed for the PR text; the bounds are the design's ceilings.
    console.info(`[measure] snapshot ${bytes(snap.text)} B, action result ${bytes(action.text)} B, click ${ms} ms`);
    expect(bytes(snap.text)).toBeLessThan(6_000);
    expect(bytes(action.text)).toBeLessThan(1_200);
  });
});
