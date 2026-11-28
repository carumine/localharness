/**
 * Every element the page drives, looked up once.
 *
 * The page is served with its markup and runs as a deferred script, so these
 * exist by the time this module is evaluated. Keeping every lookup here is
 * what lets the other modules be imported by a test that has loaded the same
 * markup, rather than only by the page.
 */
export const byId = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

export const log = byId<HTMLElement>("log");
export const welcome = byId<HTMLElement>("welcome");
export const prompt = byId<HTMLTextAreaElement>("prompt");
export const sendButton = byId<HTMLButtonElement>("send");
export const stopButton = byId<HTMLButtonElement>("stop");
export const attachButton = byId<HTMLButtonElement>("attach");
export const imageInput = byId<HTMLInputElement>("imageInput");
export const imageModeButton = byId<HTMLButtonElement>("imageMode");
export const micButton = byId<HTMLButtonElement>("mic");
export const micState = byId<HTMLElement>("micState");
export const micCancel = byId<HTMLButtonElement>("micCancel");
export const micLevel = byId<HTMLCanvasElement>("micLevel");
export const recordingBar = byId<HTMLElement>("recordingBar");
export const attachmentsElement = byId<HTMLElement>("attachments");
export const dropHint = byId<HTMLElement>("dropHint");
export const profileSelect = byId<HTMLSelectElement>("profile");
export const permissionSelect = byId<HTMLSelectElement>("permissions");
export const sshSelect = byId<HTMLSelectElement>("ssh");
export const connectionDot = byId<HTMLElement>("connectionDot");
export const sessionTitle = byId<HTMLElement>("sessionTitle");
export const statusPills = byId<HTMLElement>("statusPills");
export const contextMeter = byId<HTMLButtonElement>("contextMeter");
export const policyList = byId<HTMLElement>("policyList");
export const sessionUsage = byId<HTMLElement>("sessionUsage");
export const connectionBanner = byId<HTMLElement>("connectionBanner");
export const welcomeConfig = byId<HTMLElement>("welcomeConfig");
export const toBottom = byId<HTMLButtonElement>("toBottom");
export const settingsDialog = byId<HTMLDialogElement>("settingsDialog");
export const diagnosticDialog = byId<HTMLDialogElement>("diagnosticDialog");
export const diagnosticText = byId<HTMLElement>("diagnosticText");
export const lightbox = byId<HTMLDialogElement>("lightbox");
export const lightboxImage = byId<HTMLImageElement>("lightboxImage");
export const toasts = byId<HTMLElement>("toasts");
export const sidebarToggle = byId<HTMLButtonElement>("sidebarToggle");
export const sidebarClose = byId<HTMLButtonElement>("sidebarClose");
export const sidebarReopen = byId<HTMLButtonElement>("sidebarReopen");
export const sidebarBackdrop = byId<HTMLElement>("sidebarBackdrop");
export const historyList = byId<HTMLElement>("historyList");
export const historySearch = byId<HTMLInputElement>("historySearch");
export const mirrorsPanel = byId<HTMLElement>("mirrorsPanel");
export const mirrorsList = byId<HTMLElement>("mirrorsList");
export const mirrorDialog = byId<HTMLDialogElement>("mirrorDialog");
export const mirrorDialogTitle = byId<HTMLElement>("mirrorDialogTitle");
export const mirrorMeta = byId<HTMLElement>("mirrorMeta");
export const mirrorLog = byId<HTMLElement>("mirrorLog");
// The mailbox: the only thing a viewer may send to a copy, and text is all it is.
export const mirrorSendForm = byId<HTMLFormElement>("mirrorSendForm");
export const mirrorInput = byId<HTMLTextAreaElement>("mirrorInput");
export const mirrorSendButton = byId<HTMLButtonElement>("mirrorSend");
export const mirrorSendState = byId<HTMLElement>("mirrorSendState");
export const closeMirrorButton = byId<HTMLButtonElement>("closeMirror");
export const newChatButton = byId<HTMLButtonElement>("newChat");
export const newChatTop = byId<HTMLButtonElement>("newChatTop");
export const surfaceMode = byId<HTMLElement>("surfaceMode");
export const welcomeMode = byId<HTMLElement>("welcomeMode");
export const welcomeTitle = byId<HTMLElement>("welcomeTitle");
export const welcomeText = byId<HTMLElement>("welcomeText");
export const composerHint = byId<HTMLElement>("composerHint");
export const suggestionButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-prompt]")];

// The settings dialog.
export const themeControl = byId<HTMLElement>("themeControl");
export const sizeControl = byId<HTMLElement>("sizeControl");
export const sendKeyControl = byId<HTMLElement>("sendKeyControl");
export const languageSelect = byId<HTMLSelectElement>("languageSelect");
export const voiceEngineSelect = byId<HTMLSelectElement>("voiceEngineSelect");
export const autoplaySelect = byId<HTMLSelectElement>("autoplaySelect");
export const deviceVoiceSelect = byId<HTMLSelectElement>("deviceVoiceSelect");
export const rateInput = byId<HTMLInputElement>("rateInput");
export const rateValue = byId<HTMLOutputElement>("rateValue");
export const autoSendInput = byId<HTMLInputElement>("autoSendInput");

/** A touch screen: the keyboard would cover the answer, so focus is left alone. */
export const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
