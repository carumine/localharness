/**
 * What makes the page an installable app that can be woken by a notification:
 * the web app manifest, the service worker and the page a phone sees when it
 * has to show the shared token again.
 *
 * All three are string constants served by `server.ts`, like the page itself,
 * so nothing is read from disk at runtime. The service worker does one thing —
 * turn a push message into a notification, and a tap on it into the chat — and
 * has no `fetch` handler: it caches nothing, so no transcript ever lands in a
 * service-worker cache.
 *
 * A push message carries a kind and a profile name, never text from the chat;
 * the words are chosen here, in the device's language, which keeps the
 * message the push service relays as small and as empty as it can be.
 */
import { createHash } from "node:crypto";

/** The colours of the page's dark theme, so the splash screen matches it. */
const BACKGROUND = "#0b0c10";

export const WEB_MANIFEST = JSON.stringify({
  name: "LocalHarness",
  short_name: "LocalHarness",
  id: "/",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: BACKGROUND,
  theme_color: BACKGROUND,
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

/** The notification kinds the host sends, with their words in the page's two languages. */
export const NOTIFICATION_WORDS = {
  en: {
    finished: "Turn finished",
    approval: "Approval requested",
    error: "Turn ended with an error",
    stopped: "Turn stopped",
    test: "Test notification",
  },
  it: {
    finished: "Turno finito",
    approval: "Richiesta di approvazione",
    error: "Turno finito con un errore",
    stopped: "Turno fermato",
    test: "Avviso di prova",
  },
} as const;

export const SERVICE_WORKER_JS = `"use strict";
// LocalHarness service worker: push messages become notifications. No fetch
// handler, no cache: the chat is always read from the host.
const WORDS = ${JSON.stringify(NOTIFICATION_WORDS)};

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (error) {
    data = {};
  }
  const language = String(self.navigator.language || "en").toLowerCase().startsWith("it") ? "it" : "en";
  const words = WORDS[language];
  const kind = typeof data.kind === "string" && Object.prototype.hasOwnProperty.call(words, data.kind) ? data.kind : "finished";
  const profile = typeof data.profile === "string" ? data.profile.slice(0, 60) : "";
  event.waitUntil(
    self.registration.showNotification("LocalHarness", {
      body: profile ? words[kind] + " · " + profile : words[kind],
      tag: kind === "approval" ? "localharness-approval" : "localharness-turn",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
`;

const TOKEN_PAGE_STYLE = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:${BACKGROUND};color:#e7e9ee;font:16px/1.5 system-ui,-apple-system,sans-serif}main{width:min(360px,calc(100vw - 32px))}h1{font-size:20px;margin:0 0 16px}label{display:block;font-size:14px;margin-bottom:6px}input{box-sizing:border-box;width:100%;padding:10px 12px;border-radius:10px;border:1px solid #3a3f4b;background:#14161c;color:inherit;font:inherit}button{margin-top:12px;width:100%;padding:10px 12px;border:0;border-radius:10px;background:#8b5cf6;color:#fff;font:inherit;font-weight:600}p{color:#9aa0ab;font-size:13px}`;

/** The hash the token page's CSP names, so its one style block runs and nothing else does. */
export const TOKEN_PAGE_STYLE_HASH = `sha256-${createHash("sha256").update(TOKEN_PAGE_STYLE, "utf8").digest("base64")}`;

/**
 * Shown with the 401 to a browser that navigates to `/` without the token or a
 * live session cookie: an app on a phone's Home Screen has no address bar to
 * type `/?token=` into, and its cookie dies with every restart of the host.
 * The form only builds that same `/?token=` request; the server's answer to it
 * is unchanged.
 */
export const TOKEN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>LocalHarness</title>
<style>${TOKEN_PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>LocalHarness</h1>
<form method="get" action="/">
<label for="token">Access token</label>
<input id="token" name="token" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus>
<button type="submit">Open</button>
</form>
<p>The token is the content of the file this host was started with (--auth-token-file).</p>
</main>
</body>
</html>`;
