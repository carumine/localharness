/**
 * The reader's preferences: theme, text size, language, send key and voice.
 *
 * Kept in local storage, which is presentation only: losing it loses nothing
 * but a choice. `settings` is one object updated in place, so every module
 * that reads it sees the current choice without being told it changed.
 */
import { pickLocale, translate, type Locale, type StringKey } from "../i18n.js";
import { composerHint, newChatButton, queueStatus } from "./dom.js";
import { session } from "./state.js";

export type ThemeSetting = "auto" | "dark" | "light";
export type SizeSetting = "small" | "medium" | "large";
export type LocaleSetting = "auto" | Locale;
export type VoiceEngineSetting = "auto" | "device" | "off";
export type AutoplaySetting = "profile" | "voice" | "always" | "never";

export interface Settings {
  theme: ThemeSetting;
  size: SizeSetting;
  locale: LocaleSetting;
  sendKey: "enter" | "ctrl";
  voiceEngine: VoiceEngineSetting;
  autoplay: AutoplaySetting;
  deviceVoice: string;
  rate: number;
  /**
   * Send a dictated message as soon as it is transcribed. Off by default, and
   * only ever the reader's own choice: whisper is confident about the proper
   * nouns it gets wrong, and the composer is the one place to catch them.
   */
  autoSend: boolean;
}

const SETTINGS_KEY = "localharness.settings";
const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  size: "medium",
  locale: "auto",
  sendKey: "enter",
  voiceEngine: "auto",
  autoplay: "profile",
  deviceVoice: "",
  rate: 1,
  autoSend: false,
};

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Read the stored preferences, keeping only values this page understands. */
function loadSettings(): Settings {
  let stored: Record<string, any> = {};
  try {
    stored = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? "{}") ?? {};
  } catch {
    // Storage is presentation-only; a restrictive browser can safely refuse it.
  }
  const rate = Number(stored.rate);
  return {
    theme: oneOf(stored.theme, ["auto", "dark", "light"], DEFAULT_SETTINGS.theme),
    size: oneOf(stored.size, ["small", "medium", "large"], DEFAULT_SETTINGS.size),
    locale: oneOf(stored.locale, ["auto", "it", "en"], DEFAULT_SETTINGS.locale),
    sendKey: oneOf(stored.sendKey, ["enter", "ctrl"], DEFAULT_SETTINGS.sendKey),
    voiceEngine: oneOf(stored.voiceEngine, ["auto", "device", "off"], DEFAULT_SETTINGS.voiceEngine),
    autoplay: oneOf(stored.autoplay, ["profile", "voice", "always", "never"], DEFAULT_SETTINGS.autoplay),
    deviceVoice: typeof stored.deviceVoice === "string" ? stored.deviceVoice.slice(0, 300) : "",
    rate: Number.isFinite(rate) && rate >= 0.5 && rate <= 2 ? rate : 1,
    autoSend: stored.autoSend === true,
  };
}

export const settings: Settings = loadSettings();

export function saveSettings(): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // As above: a preference that cannot be stored is a preference for this tab.
  }
}

function browserLocale(): Locale {
  return pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

function resolveLocale(): Locale {
  return settings.locale === "auto" ? browserLocale() : settings.locale;
}

let locale: Locale = resolveLocale();

/** The language the page is showing right now. */
export function currentLocale(): Locale {
  return locale;
}

/** Re-derive the language after `settings.locale` changed. */
export function refreshLocale(): void {
  locale = resolveLocale();
}

export function t(key: StringKey, vars?: Record<string, string | number>): string {
  return translate(locale, key, vars);
}

/** Draw the host-owned queue count, in the currently selected language. */
export function refreshQueueStatus(): void {
  if (!queueStatus) return;
  const count = session.queued;
  queueStatus.hidden = !session.queuesMessages || count <= 0;
  queueStatus.textContent = queueStatus.hidden ? "" : t("queuedMessages", { count });
}

export function numberFormat(value: number, digits?: number): string {
  return value.toLocaleString(locale === "it" ? "it-IT" : "en-US", {
    ...(digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }),
  });
}

/** Rewrite every element that names a string key, in the chosen language. */
export function applyTranslations(): void {
  document.documentElement.lang = locale;
  for (const node of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    node.textContent = t(node.dataset.i18n as StringKey);
  }
  for (const node of document.querySelectorAll<HTMLElement>("[data-i18n-title]")) {
    node.title = t(node.dataset.i18nTitle as StringKey);
  }
  for (const node of document.querySelectorAll<HTMLElement>("[data-i18n-aria]")) {
    node.setAttribute("aria-label", t(node.dataset.i18nAria as StringKey));
  }
  for (const node of document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]")) {
    node.placeholder = t(node.dataset.i18nPlaceholder as StringKey);
  }
  composerHint.textContent = settings.sendKey === "ctrl" ? t("composerHintCtrl") : t("composerHint");
  newChatButton.title = `${t("newChat")} (Ctrl+Shift+O)`;
  refreshQueueStatus();
}

const lightScheme = window.matchMedia("(prefers-color-scheme: light)");

export function applyTheme(): void {
  const resolved = settings.theme === "auto" ? (lightScheme.matches ? "light" : "dark") : settings.theme;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.size = settings.size;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", resolved === "light" ? "#ffffff" : "#0b0c10");
}

/** Follow the system theme while the reader's choice is "auto". */
export function watchColorScheme(): void {
  lightScheme.addEventListener?.("change", () => {
    if (settings.theme === "auto") applyTheme();
  });
}
