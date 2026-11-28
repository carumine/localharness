/**
 * The page's own markup in a real DOM, and a host to answer it.
 *
 * Page tests run under happy-dom (`// @vitest-environment happy-dom`). The
 * modules look their elements up when they are loaded, so a test loads the
 * markup first and imports the modules after, with `await import(...)`.
 */
import { vi } from "vitest";
import { WEB_HTML } from "../../src/page/assets.js";

/**
 * Install the served page — minus its script and stylesheet, which a test does
 * not fetch — into the document.
 */
export function loadPage(): void {
  const markup = WEB_HTML.replace(/<script\b[^>]*><\/script>/g, "").replace(/<link\b[^>]*>/g, "");
  const parsed = new DOMParser().parseFromString(markup, "text/html");
  document.documentElement.lang = parsed.documentElement.lang;
  document.head.replaceChildren(...[...parsed.head.childNodes].map((node) => document.importNode(node, true)));
  document.body.replaceChildren(...[...parsed.body.childNodes].map((node) => document.importNode(node, true)));
  for (const attribute of parsed.body.attributes) document.body.setAttribute(attribute.name, attribute.value);
}

export interface HostCall {
  method: string;
  path: string;
  body: any;
}

type Answer = { status?: number; body?: unknown } | ((call: HostCall) => { status?: number; body?: unknown });

/**
 * A fake host behind `fetch`: answers by "METHOD /path", records every call.
 * A route that is not listed answers 404, which is what the real host does.
 */
export function stubHost(routes: Record<string, Answer> = {}): { calls: HostCall[]; route(key: string, answer: Answer): void } {
  const table = new Map(Object.entries(routes));
  const calls: HostCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = String(input);
    let body: unknown;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = init?.body;
    }
    const call = { method, path, body };
    calls.push(call);
    const answer = table.get(`${method} ${path}`) ?? { status: 404, body: { error: "API route not found" } };
    const { status = 200, body: payload = {} } = typeof answer === "function" ? answer(call) : answer;
    return new Response(status === 204 ? null : JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }));
  return {
    calls,
    route(key, answer) {
      table.set(key, answer);
    },
  };
}

/** A host snapshot with sensible defaults: a local text model, idle, empty chat. */
export function snapshot(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    mode: "chat",
    chatId: "current.jsonl",
    profile: "local",
    profiles: [{ name: "local", model: "test-model" }, { name: "remote", model: "big-model" }],
    model: "test-model",
    endpoint: "http://127.0.0.1:8080/v1",
    connected: true,
    contextSize: 32_768,
    supportsImages: false,
    permissionMode: "profile",
    sshMode: "profile",
    policies: { files: "ask", terminal: "ask" },
    busy: false,
    events: [],
    pendingDecisions: [],
    ...overrides,
  };
}

/** Let pending promises and one animation frame run. */
export async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

/** The toasts on screen, as text. */
export function toastTexts(): string[] {
  return [...document.querySelectorAll("#toasts .toast")].map((toast) => toast.textContent ?? "");
}
