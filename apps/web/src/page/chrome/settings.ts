/**
 * The settings dialog: theme, text size, language, send key and voice.
 *
 * Every control writes the reader's preferences and redraws only what depends
 * on them; a change of language redraws the conversation from the host, since
 * every string on the page was written in the old one.
 */
import {
  autoplaySelect,
  autoSendInput,
  byId,
  contextMeter,
  deviceVoiceSelect,
  languageSelect,
  rateInput,
  rateValue,
  sendKeyControl,
  settingsDialog,
  sizeControl,
  themeControl,
  voiceEngineSelect,
} from "../core/dom.js";
import {
  applyTheme,
  applyTranslations,
  type AutoplaySetting,
  currentLocale,
  type LocaleSetting,
  numberFormat,
  refreshLocale,
  saveSettings,
  type Settings,
  settings,
  t,
  type VoiceEngineSetting,
} from "../core/preferences.js";
import { session } from "../core/state.js";
import { showToast } from "../core/ui.js";
import { renderBootstrapFromHost } from "../conversation/hostEvents.js";
import {
  activeVoiceEngine,
  deviceVoices,
  speak,
  stopSpeaking,
  syncSpeakButtons,
  unlockAudio,
} from "../conversation/speaker.js";
import { renderNotifications } from "./notifications.js";
import { closeDrawerOnPhone } from "./sidebar.js";
import { applyState } from "./topbar.js";

function syncSegmented(group: HTMLElement, value: string): void {
  for (const button of group.querySelectorAll<HTMLButtonElement>("button[data-value]")) {
    button.setAttribute("aria-pressed", String(button.dataset.value === value));
  }
}

export function renderVoiceOptions(): void {
  const locale = currentLocale();
  const matchesLocale = (voice: SpeechSynthesisVoice): boolean => voice.lang.toLowerCase().startsWith(locale);
  const voices = deviceVoices()
    .slice()
    .sort((a, b) => Number(matchesLocale(b)) - Number(matchesLocale(a)) || a.name.localeCompare(b.name));
  deviceVoiceSelect.replaceChildren();
  const automatic = document.createElement("option");
  automatic.value = "";
  automatic.textContent = voices.length > 0 ? t("deviceVoiceDefault") : t("deviceVoiceNone");
  deviceVoiceSelect.appendChild(automatic);
  for (const voice of voices) {
    const option = document.createElement("option");
    option.value = voice.voiceURI;
    option.textContent = `${voice.name} · ${voice.lang}`;
    deviceVoiceSelect.appendChild(option);
  }
  deviceVoiceSelect.value = voices.some((voice) => voice.voiceURI === settings.deviceVoice) ? settings.deviceVoice : "";
  deviceVoiceSelect.disabled = voices.length === 0;
}

export function renderSettings(): void {
  syncSegmented(themeControl, settings.theme);
  syncSegmented(sizeControl, settings.size);
  syncSegmented(sendKeyControl, settings.sendKey);
  languageSelect.value = settings.locale;
  voiceEngineSelect.value = settings.voiceEngine;
  autoplaySelect.value = settings.autoplay;
  rateInput.value = String(settings.rate);
  rateValue.textContent = `${numberFormat(settings.rate, 2)}×`;
  autoSendInput.checked = settings.autoSend;
  renderVoiceOptions();
}

export function updateSettings(change: Partial<Settings>): void {
  Object.assign(settings, change);
  saveSettings();
  if (change.locale !== undefined) {
    refreshLocale();
    applyTranslations();
    renderBootstrapFromHost();
  }
  if (change.sendKey !== undefined) applyTranslations();
  applyTheme();
  if (change.voiceEngine !== undefined || change.deviceVoice !== undefined) {
    stopSpeaking();
    syncSpeakButtons();
    if (Object.keys(session.lastState).length > 0) applyState(session.lastState);
  }
  renderSettings();
}

export function wireSettings(): void {
  for (const [group, key] of [[themeControl, "theme"], [sizeControl, "size"], [sendKeyControl, "sendKey"]] as const) {
    group.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-value]");
      if (button?.dataset.value) updateSettings({ [key]: button.dataset.value } as Partial<Settings>);
    });
  }
  languageSelect.addEventListener("change", () => updateSettings({ locale: languageSelect.value as LocaleSetting }));
  voiceEngineSelect.addEventListener("change", () => updateSettings({ voiceEngine: voiceEngineSelect.value as VoiceEngineSetting }));
  autoplaySelect.addEventListener("change", () => updateSettings({ autoplay: autoplaySelect.value as AutoplaySetting }));
  deviceVoiceSelect.addEventListener("change", () => updateSettings({ deviceVoice: deviceVoiceSelect.value }));
  rateInput.addEventListener("input", () => {
    settings.rate = Number(rateInput.value);
    rateValue.textContent = `${numberFormat(settings.rate, 2)}×`;
    saveSettings();
  });
  autoSendInput.addEventListener("change", () => updateSettings({ autoSend: autoSendInput.checked }));
  byId("testVoice").addEventListener("click", () => {
    unlockAudio();
    if (activeVoiceEngine() === undefined) {
      showToast(t("deviceVoiceNone"), "error");
      return;
    }
    void speak(t("testVoicePhrase"));
  });
  byId("openSettings").addEventListener("click", () => {
    renderSettings();
    void renderNotifications();
    closeDrawerOnPhone();
    settingsDialog.showModal();
  });
  byId("closeSettings").addEventListener("click", () => settingsDialog.close());
  contextMeter.addEventListener("click", () => {
    renderSettings();
    settingsDialog.showModal();
  });
}
