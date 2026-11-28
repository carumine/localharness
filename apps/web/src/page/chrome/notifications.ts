/**
 * Notifications on this device, and the page's presence that decides when
 * the host sends them.
 *
 * Presence: the page tells the host whether it is on screen (Page
 * Visibility), on its event stream's URL when it connects and with a small
 * POST whenever that changes. The host notifies only when no page is in view.
 *
 * Notifications: the settings dialog registers the service worker, asks the
 * browser's permission from the click itself (iOS refuses a request that does
 * not come from a gesture), subscribes with the host's VAPID key and hands the
 * subscription to the host. The page lists every subscribed device, can turn
 * its own off and revoke any other. Where the browser cannot receive push —
 * plain HTTP, or Safari on iPhone outside a Home Screen app — the section says
 * what to do instead.
 */
import { api } from "../core/api.js";
import { byId } from "../core/dom.js";
import { t } from "../core/preferences.js";
import type { AnyRecord } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";

const notifyStatus = byId<HTMLElement>("notifyStatus");
const notifyEnable = byId<HTMLButtonElement>("notifyEnable");
const notifyDisable = byId<HTMLButtonElement>("notifyDisable");
const notifyTest = byId<HTMLButtonElement>("notifyTest");
const notifyDevices = byId<HTMLElement>("notifyDevices");

/** This page's id for its presence reports: random, and nothing about the device. */
export const pageClientId: string = (() => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
})();

export function pageVisible(): boolean {
  return document.visibilityState !== "hidden";
}

/** The event stream's URL, carrying who this page is and whether it is on screen. */
export function eventsUrl(): string {
  return `/api/events?client=${pageClientId}&visible=${pageVisible() ? "1" : "0"}`;
}

/** Say to the host whether this page is on screen; failures are silent, the stream's reconnect restates it. */
export function reportPresence(): void {
  void fetch("/api/presence", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client: pageClientId, visible: pageVisible() }),
    keepalive: true,
  }).catch(() => undefined);
}

export function wirePresence(): void {
  document.addEventListener("visibilitychange", reportPresence);
  // `pagehide` fires when iOS puts a Home Screen app away, sometimes without
  // a visibility change first.
  window.addEventListener("pagehide", () => {
    void fetch("/api/presence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client: pageClientId, visible: false }),
      keepalive: true,
    }).catch(() => undefined);
  });
}

function pushSupported(): boolean {
  return window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function appleMobile(): boolean {
  return /iPhone|iPad|iPod/u.test(navigator.userAgent) ||
    (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
}

function standalone(): boolean {
  return window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** "iPhone · Safari app": enough to tell devices apart in the list, nothing more. */
export function deviceLabel(userAgent: string = navigator.userAgent): string {
  const device = /iPhone/u.test(userAgent)
    ? "iPhone"
    : /iPad/u.test(userAgent)
      ? "iPad"
      : /Android/u.test(userAgent)
        ? "Android"
        : /Windows/u.test(userAgent)
          ? "Windows"
          : /Macintosh/u.test(userAgent)
            ? "Mac"
            : /Linux/u.test(userAgent)
              ? "Linux"
              : "Device";
  const browser = /Edg\//u.test(userAgent)
    ? "Edge"
    : /Firefox\//u.test(userAgent)
      ? "Firefox"
      : /Chrome\//u.test(userAgent)
        ? "Chrome"
        : /Safari\//u.test(userAgent)
          ? "Safari"
          : "browser";
  return `${device} · ${browser}${standalone() ? " app" : ""}`;
}

function applicationServerKey(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/gu, "+").replace(/_/gu, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function showButtons(state: { enable: boolean; disable: boolean; test: boolean }): void {
  notifyEnable.hidden = !state.enable;
  notifyDisable.hidden = !state.disable;
  notifyTest.hidden = !state.test;
}

function renderDevices(subscriptions: AnyRecord[], ownId: string | undefined): void {
  notifyDevices.replaceChildren();
  for (const entry of subscriptions) {
    const row = document.createElement("div");
    row.className = "device-row";
    const text = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = entry.id === ownId ? `${String(entry.label)} (${t("notifyThisDevice")})` : String(entry.label);
    const detail = document.createElement("small");
    const created = new Date(String(entry.createdAt));
    detail.textContent = `${String(entry.service)} · ${Number.isNaN(created.getTime()) ? "" : created.toLocaleDateString()}`;
    text.append(name, detail);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "secondary-button";
    revoke.textContent = t("notifyRevoke");
    revoke.addEventListener("click", () => {
      void (async () => {
        try {
          if (entry.id === ownId) await (await currentSubscription())?.unsubscribe();
          await api("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ id: entry.id }) });
          showToast(t("notifyRevoked", { label: String(entry.label) }));
        } catch (error) {
          showToast(errorMessage(error), "error");
        }
        await renderNotifications();
      })();
    });
    row.append(text, revoke);
    notifyDevices.appendChild(row);
  }
}

/** Redraw the section from the browser's and the host's current state. */
export async function renderNotifications(): Promise<void> {
  if (!pushSupported()) {
    showButtons({ enable: false, disable: false, test: false });
    notifyDevices.replaceChildren();
    notifyStatus.textContent = appleMobile() && !standalone()
      ? t("notifyIosHint")
      : window.isSecureContext
        ? t("notifyUnsupported")
        : t("notifyNeedsHttps");
    return;
  }
  let subscriptions: AnyRecord[];
  try {
    subscriptions = ((await api("/api/push")).subscriptions ?? []) as AnyRecord[];
  } catch {
    showButtons({ enable: false, disable: false, test: false });
    notifyDevices.replaceChildren();
    notifyStatus.textContent = t("notifyUnavailable");
    return;
  }
  let ownId: string | undefined;
  const subscription = Notification.permission === "granted" ? await currentSubscription().catch(() => null) : null;
  if (subscription) {
    // Restated on every look: a host that lost its list, or a subscription
    // the browser renewed, is put right without the user doing anything.
    try {
      const stored = await api("/api/push/subscribe", {
        method: "POST",
        body: JSON.stringify({ subscription: subscription.toJSON(), label: deviceLabel() }),
      });
      ownId = stored.subscription?.id;
      subscriptions = ((await api("/api/push")).subscriptions ?? []) as AnyRecord[];
    } catch {
      // The list below still shows what the host has.
    }
  }
  notifyStatus.textContent = Notification.permission === "denied"
    ? t("notifyDenied")
    : subscription
      ? t("notifyOn")
      : t("notifyOff");
  showButtons({
    enable: !subscription && Notification.permission !== "denied",
    disable: subscription !== null,
    test: subscriptions.length > 0,
  });
  renderDevices(subscriptions, ownId);
}

async function enable(): Promise<void> {
  // First, and straight from the click: Safari grants the permission only to
  // a request made inside the user's gesture.
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    await renderNotifications();
    return;
  }
  try {
    await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    const registration = await navigator.serviceWorker.ready;
    const { publicKey } = await api("/api/push/key");
    const subscription =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey(String(publicKey)),
      }));
    await api("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription: subscription.toJSON(), label: deviceLabel() }),
    });
  } catch (error) {
    showToast(t("notifyFailed", { error: errorMessage(error) }), "error");
  }
  await renderNotifications();
}

async function disable(): Promise<void> {
  try {
    const subscription = await currentSubscription();
    if (subscription) {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe();
      await api("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) });
    }
  } catch (error) {
    showToast(errorMessage(error), "error");
  }
  await renderNotifications();
}

export function wireNotifications(): void {
  notifyEnable.addEventListener("click", () => void enable());
  notifyDisable.addEventListener("click", () => void disable());
  notifyTest.addEventListener("click", () => {
    void api("/api/push/test", { method: "POST", body: "{}" })
      .then((result) => showToast(t("notifyTestSent", { delivered: Number(result.delivered ?? 0), failed: Number(result.failed ?? 0) })))
      .catch((error) => showToast(errorMessage(error), "error"));
  });
  // A worker registered earlier is refreshed on every visit, so a new host
  // version's worker replaces the old one.
  if (pushSupported() && Notification.permission === "granted") {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
  }
}
