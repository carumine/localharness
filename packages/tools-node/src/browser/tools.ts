/**
 * The browser tools: thin adapters over BrowserSessionManager.
 *
 * Every text that leaves here passes through the secret mask and a per-tool
 * ceiling (open 1,500 characters, an action 1,200, a wait 800...): the model
 * gets what changed, never the page again. `verify` looks at what the host
 * observed in the browser — the session alive, the element resolved, the value
 * read back, the files counted, the condition seen, the file on disk — and
 * says so: "observed in the browser", the way MCP results say "server-reported".
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  resolveRealWithinWorkspace,
  statKind,
  throwIfCancelled,
  ToolArgumentError,
} from "../common.js";
import {
  click,
  KEY_NAMES,
  resolveTarget,
  selectOptions,
  sleep,
  typeInto,
  uploadFiles,
  type Target,
} from "./actions.js";
import { buildReport, type Verdict } from "./report.js";
import { redactUrl, SecretStore, secretNamesSync } from "./secrets.js";
import { clipList, dedupe, formatRequest, parseViewport, type BrowserSession, type BrowserSessionManager } from "./session.js";
import { viewCounts, type SnapshotMode } from "./snapshot.js";

export interface BrowserToolOptions {
  /** Secret names for the browser_type description; default read from the profile. */
  secretNames?: readonly string[];
}

const CAPS = {
  open: 1_500,
  action: 1_200,
  select: 1_500,
  wait: 800,
  logs: 4_000,
  screenshot: 300,
  report: 600,
  close: 200,
} as const;

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n… cut at ${max} characters`;
  return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

function targetLabel(target: Target): string {
  return `${target.role} "${target.name}"${target.ref ? ` [${target.ref}]` : ""}`;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ToolArgumentError("INVALID_ARGS", `argument "${key}" must be a string`);
  return value.trim() === "" ? undefined : value;
}

function optionalBoolean(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw new ToolArgumentError("INVALID_ARGS", `argument "${key}" must be true or false`);
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolArgumentError("INVALID_ARGS", `argument "${key}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

function locatorArgs(args: Record<string, unknown>): { ref?: string; selector?: string } {
  const ref = optionalString(args, "ref");
  const selector = optionalString(args, "selector");
  if (ref === undefined && selector === undefined) {
    throw new ToolArgumentError("INVALID_ARGS", "give ref (from browser_snapshot) or, as an escape hatch, selector");
  }
  return { ...(ref ? { ref } : {}), ...(selector ? { selector } : {}) };
}

/** Shared tail of every tool: mask, clip, say a session ended on its own. */
async function finish(
  manager: BrowserSessionManager,
  text: string,
  cap: number,
  hint: Record<string, unknown>,
  extra: Partial<RawExecution> = {},
): Promise<RawExecution> {
  const secrets = await manager.secrets().catch(() => SecretStore.empty());
  const notice = manager.takeEndedNotice();
  return {
    observations: [
      ...(notice ? [observe("notice", notice)] : []),
      observe("stdout", clipText(secrets.mask(text), cap)),
    ],
    changedPaths: [],
    verificationHint: hint,
    ...extra,
  };
}

function requireSession(manager: BrowserSessionManager): BrowserSession {
  const session = manager.active;
  if (session === undefined || session.launched.exited) {
    const notice = manager.takeEndedNotice();
    throw new ToolArgumentError(
      "NO_SESSION",
      `no page is open${notice ? ` (${notice})` : ""}: call browser_open first`,
    );
  }
  return session;
}

/** The generic verifier: the host's own observation, or nothing to stand on. */
async function verifyObserved(_args: Record<string, unknown>, raw: RawExecution): Promise<Verification> {
  const hint = raw.verificationHint as { observed?: string; file?: string; bytes?: number } | undefined;
  if (hint?.file !== undefined) {
    try {
      const info = await stat(hint.file);
      return info.size === hint.bytes
        ? { status: "success", details: `file on disk with the ${hint.bytes} bytes the browser returned` }
        : { status: "failure", details: `the file on disk has ${info.size} bytes, ${hint.bytes} were written` };
    } catch {
      return { status: "failure", details: `the file is not on disk: ${hint.file}` };
    }
  }
  return hint?.observed
    ? { status: "success", details: `observed in the browser: ${hint.observed}` }
    : { status: "failure", details: "nothing was observed in the browser" };
}

export function createBrowserTools(manager: BrowserSessionManager, options: BrowserToolOptions = {}): ToolAdapter[] {
  const secretNames = options.secretNames ?? secretNamesSync(manager.config.secretsFile);
  const noticed = new WeakSet<BrowserSession>();
  const common = { category: "browser" as const };

  const open: ToolAdapter = {
    spec: {
      name: "browser_open",
      description:
        "Open a page of the application under test in the host's browser (one tab per chat; a second call navigates the same tab). " +
        `Allowed origins: ${manager.guard.describe()}; anything else is blocked by the host. ` +
        "Returns status, final URL, title, element counts and console/network errors, not the page: call browser_snapshot next.",
      parameters: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "Absolute http(s) URL, e.g. http://localhost:4200/orders" },
          viewport: { type: "string", description: "desktop (1366x900, default), mobile (390x844) or WIDTHxHEIGHT" },
          wait_ready_ms: {
            type: "integer",
            description: "Keep retrying a refused connection for this long while the app starts (0-120000, default 30000)",
          },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const url = optionalString(args, "url")?.trim();
      if (url === undefined) throw new ToolArgumentError("INVALID_ARGS", 'argument "url" must be a non-empty string');
      const refusal = manager.guard.navigationRefusal(url);
      if (refusal !== undefined) throw new ToolArgumentError("ORIGIN_NOT_ALLOWED", refusal);
      const viewport = parseViewport(args.viewport);
      const waitReadyMs = optionalInteger(args, "wait_ready_ms", 30_000, 0, 120_000);
      throwIfCancelled(context?.signal, "the browser launch");
      const session = await manager.ensure();
      manager.touch();
      const started = Date.now();
      const networkStart = session.network.length;
      const consoleStart = session.consoleEntries.length;
      const blockedStart = session.blocked.length;
      session.actionNetworkStart = networkStart;
      let result: Awaited<ReturnType<BrowserSession["navigate"]>>;
      try {
        result = await session.navigate(url, waitReadyMs, viewport, context?.signal);
      } catch (error) {
        session.journal.add({
          tool: "browser_open",
          target: redactUrl(url),
          ok: false,
          detail: `${(error as { code?: string }).code ?? "ERROR"}: ${error instanceof Error ? error.message : String(error)}`,
          durationMs: Date.now() - started,
          url: redactUrl(session.url),
          network: [],
          consoleErrors: [],
        });
        throw error;
      }
      await session.outputFolder(session.url);
      const view = await session.view("interactive");
      const counts = viewCounts(view);
      const origin = (() => {
        try {
          return new URL(session.url).origin;
        } catch {
          return undefined;
        }
      })();
      const failed = session.network
        .slice(networkStart)
        .filter((entry) => entry.failed !== undefined || (entry.status ?? 0) >= 400)
        .map((entry) => formatRequest(entry, origin));
      const errors = session.consoleErrorsSince(consoleStart);
      const blocked = session.blocked.slice(blockedStart);
      const lines = [
        `opened: ${redactUrl(session.url)} | HTTP ${result.status ?? "?"} | title "${session.title}"`,
        `page: ${counts.headings} headings, ${counts.fields} fields, ${counts.buttons} buttons, ${counts.links} links — call browser_snapshot to see them`,
        `console: ${errors.length === 0 ? "0 errors" : `${errors.length} errors: ${clipList(errors, 3)}`}`,
        ...(failed.length > 0 ? [`failed requests: ${clipList(failed, 5)}`] : []),
        ...(blocked.length > 0 ? [`blocked (outside the allowed origins): ${clipList(blocked, 3)}`] : []),
        ...(result.retries > 0 ? [`the server refused ${result.retries} times while starting, then answered`] : []),
        ...(result.loadSeen ? [] : ["note: the load event did not fire within 30 s; the page may still be loading"]),
      ];
      session.journal.add({
        tool: "browser_open",
        target: redactUrl(url),
        ok: true,
        detail: `opened ${redactUrl(session.url)} (HTTP ${result.status ?? "?"})`,
        durationMs: Date.now() - started,
        url: redactUrl(session.url),
        network: failed,
        consoleErrors: errors,
      });
      return finish(manager, lines.join("\n"), CAPS.open, {
        observed: `session alive at ${redactUrl(session.url)}, inside the allowed origins`,
      });
    }),
    async verify(args, raw) {
      const session = manager.active;
      if (session === undefined || session.launched.exited) return { status: "failure", details: "the browser is not running" };
      if (!manager.guard.isAllowed(session.url)) {
        return { status: "failure", details: `the page ended outside the allowed origins: ${redactUrl(session.url)}` };
      }
      return verifyObserved(args, raw);
    },
    pendingNotice() {
      const session = manager.active;
      if (session === undefined || session.reportWritten || session.journal.length === 0 || noticed.has(session)) return undefined;
      noticed.add(session);
      return `The browser session is still open on ${redactUrl(session.url)} with ${session.journal.length} steps and no report: call browser_report, then browser_close.`;
    },
  };

  const snapshot: ToolAdapter = {
    spec: {
      name: "browser_snapshot",
      description:
        "The current page as text: interactive elements, named containers and messages, one per line with a ref [eN] to act on. " +
        "An open modal dialog shows alone; tables show 5 rows, lists 30 items. Narrow with scope (a ref) or filter (text).",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", description: "Ref of a subtree to show whole (a table, a dialog, a form)" },
          filter: { type: "string", description: "Show only lines containing this text, with their containers" },
          mode: { type: "string", enum: ["interactive", "text", "full"], description: "interactive (default), text (also static text), full" },
          max_chars: { type: "integer", description: `1000-20000, default ${manager.config.snapshotMaxChars}` },
        },
      },
      readonly: true,
      ...common,
    },
    execute: guardedExecute(async (args) => {
      const session = requireSession(manager);
      manager.touch();
      const modeRaw = optionalString(args, "mode") ?? "interactive";
      if (!["interactive", "text", "full"].includes(modeRaw)) {
        throw new ToolArgumentError("INVALID_ARGS", "mode must be interactive, text or full");
      }
      const maxChars = optionalInteger(args, "max_chars", manager.config.snapshotMaxChars, 1_000, 20_000);
      const scope = optionalString(args, "scope");
      const filter = optionalString(args, "filter");
      const text = await session.snapshot({
        mode: modeRaw as SnapshotMode,
        maxChars,
        ...(scope ? { scope } : {}),
        ...(filter ? { filter } : {}),
      });
      return finish(manager, text, maxChars, { observed: `snapshot ${session.snapshots} of ${redactUrl(session.url)}` });
    }),
    verify: verifyObserved,
  };

  const clickTool: ToolAdapter = {
    spec: {
      name: "browser_click",
      description:
        "Click an element by ref. Waits until it stops moving and nothing covers it (else COVERED says what is on top), " +
        "then waits for the page's requests to settle. Returns what changed, the requests it caused and console errors.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref from browser_snapshot, e.g. e45" },
          selector: { type: "string", description: "CSS selector, only when no ref fits" },
          double: { type: "boolean", description: "Double click" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const session = requireSession(manager);
      manager.touch();
      const locator = locatorArgs(args);
      const double = optionalBoolean(args, "double", false);
      const report = await session.action("browser_click", context?.signal, async (ctx) => {
        const target = await resolveTarget(ctx, locator);
        const done = await click(ctx, target, { double });
        return {
          ok: `${double ? "double-click" : "click"} on ${targetLabel(target)}${done.waitedMs > 300 ? ` (waited ${done.waitedMs} ms until it was clickable)` : ""}`,
          target,
          notes: target.refound ? [`note: ${target.refound}`] : [],
        };
      });
      return finish(manager, report.text, CAPS.action, { observed: `element resolved and the click delivered (step ${report.step.n})` });
    }),
    verify: verifyObserved,
  };

  const typeTool: ToolAdapter = {
    spec: {
      name: "browser_type",
      description:
        "Type into a field by ref: exactly one of text, secret (the NAME of a test credential: the host types its value, which you never see) or key. " +
        (secretNames.length > 0 ? `Secret names: ${secretNames.join(", ")}. ` : "No secret names are configured. ") +
        "Password fields refuse text. Returns the value read back, what changed and the requests.",
      parameters: {
        type: "object",
        required: ["ref"],
        properties: {
          ref: { type: "string", description: "Ref of the field" },
          text: { type: "string", description: "Text to type" },
          secret: { type: "string", description: "Name of a secret, e.g. E2E_PASSWORD" },
          key: { type: "string", description: `A key to press: ${KEY_NAMES.join(", ")}` },
          clear: { type: "boolean", description: "Replace the current content (default true)" },
          submit: { type: "boolean", description: "Press Enter at the end" },
          slowly: { type: "boolean", description: "One key at a time, for masks and autocomplete fields" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const session = requireSession(manager);
      manager.touch();
      const ref = optionalString(args, "ref");
      if (ref === undefined) throw new ToolArgumentError("INVALID_ARGS", 'argument "ref" is required');
      const text = typeof args.text === "string" ? args.text : undefined;
      if (args.text !== undefined && text === undefined) throw new ToolArgumentError("INVALID_ARGS", 'argument "text" must be a string');
      const secretName = optionalString(args, "secret");
      const key = optionalString(args, "key");
      const given = [text !== undefined, secretName !== undefined, key !== undefined].filter(Boolean).length;
      if (given !== 1) throw new ToolArgumentError("INVALID_ARGS", "give exactly one of text, secret or key");
      if (key !== undefined && !KEY_NAMES.includes(key)) {
        throw new ToolArgumentError("INVALID_ARGS", `unknown key ${JSON.stringify(key)} (known: ${KEY_NAMES.join(", ")})`);
      }
      const secretValue = secretName === undefined ? undefined : (await manager.secrets()).value(secretName);
      const clear = optionalBoolean(args, "clear", true);
      const submit = optionalBoolean(args, "submit", false);
      const slowly = optionalBoolean(args, "slowly", false);
      let observed = "";
      const report = await session.action("browser_type", context?.signal, async (ctx) => {
        const target = await resolveTarget(ctx, { ref });
        const content = secretValue ?? text;
        const done = await typeInto(
          ctx,
          target,
          {
            ...(content === undefined ? {} : { content }),
            secret: secretValue !== undefined,
            ...(key ? { key } : {}),
            clear,
            submit,
            slowly,
          },
          { allowLiteralPasswords: manager.config.allowLiteralPasswords },
        );
        const notes: string[] = [];
        const back = done.readBack;
        if (secretValue !== undefined) {
          const length = back?.kind === "password" ? back.length : back?.value?.length;
          observed = `secret ${secretName} typed; field holds ${length ?? "?"} characters`;
          notes.push(`read back: ${length ?? "?"} characters (secret, value not shown)`);
          if (clear && length !== undefined && length !== secretValue.length) {
            notes.push(`note: the field holds ${length} characters, the secret has ${secretValue.length}`);
          }
        } else if (back !== undefined) {
          const shown = back.kind === "password" ? `${back.length ?? 0} characters (password)` : JSON.stringify(back.value ?? "");
          observed = `value read back: ${shown}`;
          notes.push(`read back: ${shown}`);
          if (clear && text !== undefined && back.kind === "value" && back.value !== text) {
            notes.push("note: the field shows something else than what was typed (a mask or formatter may have changed it)");
          }
        } else {
          observed = key ? `key ${key} delivered` : "input delivered";
        }
        if (target.refound) notes.push(`note: ${target.refound}`);
        const what = secretName !== undefined ? `secret ${secretName}` : key !== undefined ? `key ${key}` : `"${text}"`;
        return {
          ok: `typed ${what} into ${targetLabel(target)}${submit ? " and pressed Enter" : ""}`,
          target,
          notes,
        };
      });
      return finish(manager, report.text, CAPS.action, { observed });
    }),
    verify: verifyObserved,
  };

  const selectTool: ToolAdapter = {
    spec: {
      name: "browser_select",
      description:
        "Choose options by visible label in a select or combo (native select, or an ARIA combo such as PrimeNG p-select/p-multiselect: " +
        "opened, picked and closed in one call). Lists the available options when one is missing.",
      parameters: {
        type: "object",
        required: ["ref"],
        properties: {
          ref: { type: "string", description: "Ref of the select or combobox" },
          option: { type: "string", description: "Label of the option" },
          options: { type: "array", items: { type: "string" }, description: "Labels, for a multi-select" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const session = requireSession(manager);
      manager.touch();
      const ref = optionalString(args, "ref");
      if (ref === undefined) throw new ToolArgumentError("INVALID_ARGS", 'argument "ref" is required');
      const single = optionalString(args, "option");
      const many = Array.isArray(args.options) ? args.options.filter((value): value is string => typeof value === "string" && value.trim() !== "") : [];
      const labels = single !== undefined ? [single, ...many] : many;
      if (labels.length === 0) throw new ToolArgumentError("INVALID_ARGS", "give option or options");
      let observed = "";
      const report = await session.action("browser_select", context?.signal, async (ctx) => {
        const target = await resolveTarget(ctx, { ref });
        const done = await selectOptions(ctx, target, labels);
        const shown = done.readBack?.labels ? done.readBack.labels.join(", ") : done.chosen.join(", ");
        observed = done.native ? `selected options read back: ${shown}` : `options clicked: ${done.chosen.join(", ")}`;
        return {
          ok: `selected ${done.chosen.map((label) => `"${label}"`).join(", ")} in ${targetLabel(target)}`,
          target,
          notes: done.native && done.readBack?.labels ? [`read back: ${shown}`] : [],
        };
      });
      return finish(manager, report.text, CAPS.select, { observed });
    }),
    verify: verifyObserved,
  };

  const uploadTool: ToolAdapter = {
    spec: {
      name: "browser_upload",
      description:
        "Give workspace files to a file input (also a hidden one) or to the button that opens the file chooser. " +
        `Paths relative to the workspace, at most ${MAX_UPLOAD_FILES} files and 50 MB in all.`,
      parameters: {
        type: "object",
        required: ["ref", "paths"],
        properties: {
          ref: { type: "string", description: "Ref of the file input or of the button that opens the chooser" },
          paths: { type: "array", items: { type: "string" }, description: "Workspace-relative paths" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const session = requireSession(manager);
      manager.touch();
      const ref = optionalString(args, "ref");
      if (ref === undefined) throw new ToolArgumentError("INVALID_ARGS", 'argument "ref" is required');
      if (!Array.isArray(args.paths) || args.paths.length === 0 || args.paths.some((path) => typeof path !== "string")) {
        throw new ToolArgumentError("INVALID_ARGS", 'argument "paths" must be a non-empty list of workspace paths');
      }
      const paths = args.paths as string[];
      if (paths.length > MAX_UPLOAD_FILES) throw new ToolArgumentError("TOO_MANY_FILES", `at most ${MAX_UPLOAD_FILES} files per upload`);
      const files: Array<{ path: string; absolute: string; bytes: number }> = [];
      for (const path of paths) {
        const absolute = await resolveRealWithinWorkspace(manager.workspaceRoot, path);
        if ((await statKind(absolute)) !== "file") throw new ToolArgumentError("NOT_A_FILE", `not a file: ${path}`);
        files.push({ path, absolute, bytes: (await stat(absolute)).size });
      }
      const total = files.reduce((sum, file) => sum + file.bytes, 0);
      if (total > MAX_UPLOAD_BYTES) throw new ToolArgumentError("TOO_LARGE", `${total} bytes in all; an upload is at most ${MAX_UPLOAD_BYTES}`);
      let observed = "";
      const report = await session.action("browser_upload", context?.signal, async (ctx) => {
        const target = await resolveTarget(ctx, { ref });
        const done = await uploadFiles(ctx, target, files.map((file) => file.absolute));
        const count = done.readBack?.files;
        if (count !== files.length) {
          throw new ToolArgumentError(
            "UPLOAD_NOT_SET",
            `the input holds ${count ?? "?"} files after the upload, ${files.length} were given`,
          );
        }
        observed = done.readBack?.reset ? `${count} files on the change event` : `input.files.length is ${count}`;
        return {
          ok: `set ${files.length} file${files.length === 1 ? "" : "s"} on ${targetLabel(target)}${done.through === "chooser" ? " through its file chooser" : ""}: ` +
            files.map((file) => `${file.path} (${file.bytes} bytes)`).join(", "),
          target,
          notes: [
            done.readBack?.reset
              ? `read back: ${count} file${count === 1 ? "" : "s"} on the change event; the page emptied the input afterwards`
              : `read back: input.files.length = ${count}`,
          ],
        };
      });
      return finish(manager, report.text, CAPS.action, { observed });
    }),
    verify: verifyObserved,
  };

  const waitTool: ToolAdapter = {
    spec: {
      name: "browser_wait",
      description:
        "Wait until every given condition holds: text visible, text_gone, url containing a string, or a request such as \"POST /api/orders\" " +
        "(requests since the start of the last action count, so a response that already came counts) with status (2xx default). " +
        "Give check to record it as a verification in the report.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          text_gone: { type: "string" },
          url: { type: "string", description: "Substring of the URL" },
          request: { type: "string", description: "\"METHOD /path\" or a path substring" },
          status: { type: "string", description: "2xx (default), 4xx, or an exact code such as 201" },
          timeout_ms: { type: "integer", description: "Default 10000, max 120000" },
          check: { type: "string", description: "Label of this verification in the report" },
        },
      },
      readonly: true,
      ...common,
    },
    execute: guardedExecute(async (args, context) => {
      const session = requireSession(manager);
      manager.touch();
      const text = optionalString(args, "text");
      const gone = optionalString(args, "text_gone");
      const url = optionalString(args, "url");
      const request = optionalString(args, "request");
      const status = optionalString(args, "status") ?? (typeof args.status === "number" ? String(args.status) : "2xx");
      const timeoutMs = optionalInteger(args, "timeout_ms", 10_000, 0, 120_000);
      const check = optionalString(args, "check");
      if (!text && !gone && !url && !request) throw new ToolArgumentError("INVALID_ARGS", "give at least one of text, text_gone, url, request");
      const match = /^([A-Z]+)\s+(\S.*)$/u.exec(request ?? "");
      const method = match ? match[1] : undefined;
      const path = match ? match[2]!.trim() : request;
      const statusOk = (code: number | undefined): boolean => {
        if (code === undefined) return false;
        if (/^\dxx$/iu.test(status)) return Math.floor(code / 100) === Number(status[0]);
        return String(code) === status.trim();
      };
      const started = Date.now();
      const describe = [
        ...(text ? [`text "${text}" visible`] : []),
        ...(gone ? [`text "${gone}" gone`] : []),
        ...(url ? [`url contains "${url}"`] : []),
        ...(request ? [`request ${request} ${status}`] : []),
      ].join(" and ");
      let hit: string | undefined;
      for (;;) {
        throwIfCancelled(context?.signal, "browser_wait");
        let ok = true;
        if (text || gone) {
          const page = await session.pageText().catch(() => ({ text: "", url: session.url, title: "" }));
          if (text && !page.text.includes(text)) ok = false;
          if (gone && page.text.includes(gone)) ok = false;
        }
        if (ok && url && !session.url.includes(url)) {
          await session.refreshInfo();
          if (!session.url.includes(url)) ok = false;
        }
        if (ok && request) {
          const found = session.network
            .slice(session.actionNetworkStart)
            .find((entry) => (method === undefined || entry.method === method) && entry.url.includes(path ?? "") && statusOk(entry.status));
          if (found === undefined) ok = false;
          else hit = formatRequest(found, (() => { try { return new URL(session.url).origin; } catch { return undefined; } })());
        }
        if (ok) break;
        if (Date.now() - started >= timeoutMs) {
          const view = await session.view("interactive").catch(() => undefined);
          const alerts = view?.all.filter((node) => node.kind === "message").map((node) => `${node.role} "${node.name}"`) ?? [];
          const origin = (() => { try { return new URL(session.url).origin; } catch { return undefined; } })();
          const recent = session.network.slice(-5).map((entry) => formatRequest(entry, origin));
          session.journal.add({
            tool: "browser_wait",
            target: describe,
            ok: false,
            detail: `TIMEOUT after ${timeoutMs} ms waiting for ${describe}`,
            durationMs: Date.now() - started,
            url: redactUrl(session.url),
            network: [],
            consoleErrors: [],
            ...(check ? { check: { label: check, passed: false } } : {}),
          });
          const screenshot = await session.autoScreenshot(`wait-${session.journal.length}-failed`);
          if (screenshot) {
            const last = session.journal.last();
            if (last) last.screenshot = screenshot;
          }
          throw new ToolArgumentError(
            "TIMEOUT",
            clipText(
              `${describe} did not happen within ${timeoutMs} ms. Instead: url ${redactUrl(session.url)}; ` +
                `messages: ${alerts.length === 0 ? "none" : clipList(alerts, 3)}; last requests: ${recent.length === 0 ? "none" : recent.join("; ")}`,
              CAPS.wait,
            ),
          );
        }
        await sleep(100, context?.signal);
      }
      const waited = Date.now() - started;
      session.journal.add({
        tool: "browser_wait",
        target: describe,
        ok: true,
        detail: `${describe} after ${waited} ms${hit ? `: ${hit}` : ""}`,
        durationMs: waited,
        url: redactUrl(session.url),
        network: hit ? [hit] : [],
        consoleErrors: [],
        ...(check ? { check: { label: check, passed: true } } : {}),
      });
      return finish(
        manager,
        `ok: ${describe} after ${waited} ms${hit ? ` (${hit})` : ""}${check ? `; check "${check}" passed` : ""}`,
        CAPS.wait,
        { observed: `${describe}${hit ? `: ${hit}` : ""}` },
      );
    }),
    verify: verifyObserved,
  };

  const logsTool: ToolAdapter = {
    spec: {
      name: "browser_logs",
      description:
        "Console messages and network requests of the session, deduplicated with counts: method, path, status and time, never bodies or headers.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["console", "network", "all"], description: "Default all" },
          level: { type: "string", enum: ["error", "warn", "all"], description: "error (default): console errors, failed and 4xx/5xx requests" },
          since: { type: "string", enum: ["last", "start"], description: "last (default): since the previous browser_logs; start: the whole session" },
          filter: { type: "string", description: "Only lines containing this text" },
        },
      },
      readonly: true,
      ...common,
    },
    execute: guardedExecute(async (args) => {
      const session = requireSession(manager);
      manager.touch();
      const kind = optionalString(args, "kind") ?? "all";
      const level = optionalString(args, "level") ?? "error";
      const since = optionalString(args, "since") ?? "last";
      const filter = optionalString(args, "filter")?.toLowerCase();
      if (!["console", "network", "all"].includes(kind)) throw new ToolArgumentError("INVALID_ARGS", "kind must be console, network or all");
      if (!["error", "warn", "all"].includes(level)) throw new ToolArgumentError("INVALID_ARGS", "level must be error, warn or all");
      if (!["last", "start"].includes(since)) throw new ToolArgumentError("INVALID_ARGS", "since must be last or start");
      const consoleFrom = since === "start" ? 0 : session.logsConsoleMark;
      const networkFrom = since === "start" ? 0 : session.logsNetworkMark;
      const keep = (line: string) => filter === undefined || line.toLowerCase().includes(filter);
      const lines: string[] = [];
      if (kind !== "network") {
        const entries = session.consoleEntries
          .slice(consoleFrom)
          .filter((entry) => level === "all" || entry.level === "error" || (level === "warn" && entry.level === "warn"))
          .map((entry) => `console ${entry.level}: ${entry.text}`)
          .filter(keep);
        lines.push(...dedupe(entries));
      }
      if (kind !== "console") {
        const origin = (() => { try { return new URL(session.url).origin; } catch { return undefined; } })();
        const entries = session.network
          .slice(networkFrom)
          .filter((entry) => {
            const bad = entry.failed !== undefined || (entry.status ?? 0) >= 400;
            if (level === "error") return bad;
            if (level === "warn") return bad || (entry.status ?? 0) >= 300;
            return true;
          })
          .map((entry) => `network: ${formatRequest(entry, origin)}`)
          .filter(keep);
        lines.push(...dedupe(entries.map((line) => line.replace(/ \(\d+ ms\)$/u, ""))));
        lines.push(...dedupe(session.blocked.map((line) => `blocked: ${line}`)).filter(keep));
      }
      session.logsConsoleMark = session.consoleEntries.length;
      session.logsNetworkMark = session.network.length;
      const text = lines.length === 0 ? `no ${level === "all" ? "" : `${level} `}entries ${since === "last" ? "since the last browser_logs" : "in this session"}` : lines.join("\n");
      return finish(manager, text, CAPS.logs, { observed: `${lines.length} log lines read from the session` });
    }),
    verify: verifyObserved,
  };

  const screenshotTool: ToolAdapter = {
    spec: {
      name: "browser_screenshot",
      description:
        "Save a PNG of the page (or of one element) in the session folder of the workspace, for the report. The image is not shown to you.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short name, e.g. saved-order" },
          ref: { type: "string", description: "Only this element" },
          full_page: { type: "boolean", description: "The whole scrollable page" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args) => {
      const session = requireSession(manager);
      manager.touch();
      const name = optionalString(args, "name") ?? "screenshot";
      const ref = optionalString(args, "ref");
      const shot = await session.screenshot(name, { ...(ref ? { ref } : {}), fullPage: optionalBoolean(args, "full_page", false) });
      session.journal.add({
        tool: "browser_screenshot",
        ok: true,
        detail: `screenshot ${shot.path}`,
        durationMs: 0,
        url: redactUrl(session.url),
        network: [],
        consoleErrors: [],
        screenshot: shot.path,
      });
      return finish(manager, `saved ${shot.path} (${shot.width}x${shot.height}, ${shot.bytes} bytes)`, CAPS.screenshot, {
        file: shot.absolute,
        bytes: shot.bytes,
      }, {
        changedPaths: [{ path: shot.path, expectedKind: "file", operation: "create" }],
      });
    }),
    verify: verifyObserved,
  };

  const reportTool: ToolAdapter = {
    spec: {
      name: "browser_report",
      description:
        "Write the session report (report.md and a self-contained report.html with screenshots) from the host's journal of steps. " +
        "The outcome is computed by the host (passed only if no kept step failed and every check passed); your verdict is shown apart. " +
        "Publish report.html with artifact_publish if the user wants a page.",
      parameters: {
        type: "object",
        required: ["title", "summary", "verdict"],
        properties: {
          title: { type: "string", description: "What was tested, e.g. Create a case with an attachment" },
          summary: { type: "string", description: "What happened and what you saw (max 2000 characters)" },
          verdict: { type: "string", enum: ["passed", "failed", "blocked"], description: "Your judgement" },
          steps: { type: "array", items: { type: "integer" }, description: "Step numbers to keep; absent: all" },
        },
      },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async (args) => {
      const session = requireSession(manager);
      manager.touch();
      const title = optionalString(args, "title");
      const summary = optionalString(args, "summary");
      const verdict = optionalString(args, "verdict");
      if (title === undefined || summary === undefined) throw new ToolArgumentError("INVALID_ARGS", "title and summary are required");
      if (verdict !== "passed" && verdict !== "failed" && verdict !== "blocked") {
        throw new ToolArgumentError("INVALID_ARGS", "verdict must be passed, failed or blocked");
      }
      if (summary.length > 2_000) throw new ToolArgumentError("INVALID_ARGS", "summary is at most 2000 characters");
      const steps = Array.isArray(args.steps)
        ? args.steps.filter((value): value is number => typeof value === "number" && Number.isInteger(value))
        : undefined;
      // The page as it ends, for the report.
      const final = await session.autoScreenshot("final");
      if (final) {
        session.journal.add({
          tool: "browser_screenshot",
          ok: true,
          detail: `final screenshot ${final}`,
          durationMs: 0,
          url: redactUrl(session.url),
          network: [],
          consoleErrors: [],
          screenshot: final,
        });
      }
      const secrets = await manager.secrets().catch(() => SecretStore.empty());
      const content = buildReport(session, { title: title.slice(0, 200), summary, verdict: verdict as Verdict, ...(steps ? { steps } : {}) }, (text) =>
        secrets.mask(text),
      );
      const folder = await session.outputFolder(session.url);
      const mdPath = join(folder, "report.md");
      const htmlPath = join(folder, "report.html");
      const existed = await Promise.all([mdPath, htmlPath].map((path) => statKind(path)));
      await writeFile(mdPath, content.markdown, "utf8");
      await writeFile(htmlPath, content.html, "utf8");
      session.reportWritten = true;
      const md = session.relative(mdPath);
      const html = session.relative(htmlPath);
      const differs = (verdict === "passed") !== (content.outcome === "passed");
      return finish(
        manager,
        `report: ${md} and ${html} (${Buffer.byteLength(content.html)} bytes, ${content.embedded} screenshots embedded)\n` +
          `outcome (host): ${content.outcome} — ${content.reason}\n` +
          `your verdict: ${verdict}${differs ? " — it differs from the host's outcome, and the report says so at the top" : ""}`,
        CAPS.report,
        {
          files: [
            { file: mdPath, bytes: Buffer.byteLength(content.markdown) },
            { file: htmlPath, bytes: Buffer.byteLength(content.html) },
          ],
        },
        {
          changedPaths: [
            { path: md, expectedKind: "file", operation: existed[0] === "file" ? "update" : "create" },
            { path: html, expectedKind: "file", operation: existed[1] === "file" ? "update" : "create" },
          ],
        },
      );
    }),
    async verify(_args, raw) {
      const hint = raw.verificationHint as { files?: Array<{ file: string; bytes: number }> } | undefined;
      if (!hint?.files || hint.files.length === 0) return { status: "failure", details: "no report was written" };
      for (const { file, bytes } of hint.files) {
        const size = await fileBytes(file);
        if (size !== bytes) {
          return { status: "failure", details: `${file} holds ${size ?? "no"} bytes, ${bytes} were written` };
        }
      }
      return { status: "success", details: `report files re-read from disk with the bytes written (${hint.files.length})` };
    },
  };

  const closeTool: ToolAdapter = {
    spec: {
      name: "browser_close",
      description: "Close the browser of this chat and remove its temporary profile. Write browser_report first.",
      parameters: { type: "object", properties: {} },
      readonly: false,
      ...common,
    },
    execute: guardedExecute(async () => {
      const session = manager.active;
      const reported = session?.reportWritten ?? false;
      const closed = await manager.close();
      if (closed === undefined) return finish(manager, "no browser was open", CAPS.close, { observed: "no browser running" });
      const minutes = Math.floor(closed.durationMs / 60_000);
      const seconds = Math.round((closed.durationMs % 60_000) / 1000);
      return finish(
        manager,
        `closed after ${minutes > 0 ? `${minutes} min ` : ""}${seconds} s, ${closed.steps} steps${reported || closed.steps === 0 ? "" : "; no report was written"}`,
        CAPS.close,
        { observed: "browser closed" },
      );
    }),
    async verify() {
      return manager.active === undefined
        ? { status: "success", details: "observed: no browser session is running" }
        : { status: "failure", details: "a browser session is still running" };
    },
  };

  return [open, snapshot, clickTool, typeTool, selectTool, uploadTool, waitTool, logsTool, screenshotTool, reportTool, closeTool];
}

/** Read back a written file's size; used by the report's verifier too. */
export async function fileBytes(path: string): Promise<number | undefined> {
  try {
    return (await readFile(path)).byteLength;
  } catch {
    return undefined;
  }
}
