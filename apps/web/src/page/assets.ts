/**
 * The page and its stylesheet, as string constants served by `server.ts`.
 *
 * Held here rather than as files on disk so the markup ships inside the bundle:
 * there is no asset directory to resolve at runtime, and nothing under the
 * workspace can be served by mistake. The document carries no inline script —
 * behaviour lives in `client.js`, which is what lets the CSP forbid inline
 * script outright — and every element the client touches is addressed by a
 * stable `id`.
 *
 * The text in the markup is English and stays that way: it is what shows before
 * `client.js` runs, and it is the fallback language. Elements carrying a
 * `data-i18n*` attribute are rewritten by the client from `i18n.ts` into the
 * browser's language.
 */

/** The brand mark, used by the sidebar, the welcome panel and every AI turn. */
const BRAND_PATHS = `<path d="M10 2.6 16.4 6.3v7.4L10 17.4 3.6 13.7V6.3z" /><path d="m7 8.2 3-1.7 3 1.7v3.6l-3 1.7-3-1.7z" /><circle cx="10" cy="10" r="1.15" />`;

const icon = (path: string, className = "icon"): string =>
  `<svg class="${className}" viewBox="0 0 20 20" aria-hidden="true"><path d="${path}" /></svg>`;

export const ICONS = {
  menu: "M3.5 5.5h13M3.5 10h13M3.5 14.5h13",
  close: "m5.5 5.5 9 9m0-9-9 9",
  compose: "M9 4.5H5.5A1.5 1.5 0 0 0 4 6v8.5A1.5 1.5 0 0 0 5.5 16H14a1.5 1.5 0 0 0 1.5-1.5V11M13.2 3.8a1.5 1.5 0 0 1 2.1 2.1L10 11.2l-2.6.8.8-2.6z",
  search: "M8.8 14.1a5.3 5.3 0 1 0 0-10.6 5.3 5.3 0 0 0 0 10.6Zm3.9-1.4 3.8 3.8",
  settings: "M4 6h7m4 0h1M4 14h2m4 0h6M13 4v4M8 12v4",
  pulse: "M3 10h3l2-5 4 10 2-5h3",
  attach: "M14.5 9.5 9.6 14.4a3.2 3.2 0 0 1-4.5-4.5l5.6-5.6a2.1 2.1 0 0 1 3 3l-5.4 5.4a1 1 0 0 1-1.5-1.5l4.9-4.9",
  mic: "M10 3.4a2.1 2.1 0 0 1 2.1 2.1v3.8a2.1 2.1 0 0 1-4.2 0V5.5A2.1 2.1 0 0 1 10 3.4ZM5.7 9.1a4.3 4.3 0 0 0 8.6 0M10 13.4V16",
  send: "M10 15.5v-11M5.5 9 10 4.5 14.5 9",
  arrowDown: "M10 4.5v11m-4.5-4.5 4.5 4.5 4.5-4.5",
  lightbulb: "M10 3a5 5 0 0 0-3 9v1.5h6V12a5 5 0 0 0-3-9ZM8 16.5h4",
  code: "m7 6-4 4 4 4m6-8 4 4-4 4M11 4.5 9 15.5",
  image: "M4.5 4.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Zm0 8.5 3.5-3.5 3 3 2-2 3.5 3.5M12.8 7.8h.01",
  document: "M6 3.5h5.5L15 7v8.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Zm5.5 0V7H15M7.5 10.5h5M7.5 13h5",
  map: "M3.5 5.5 7.5 4l5 1.5 4-1.5v10.5l-4 1.5-5-1.5-4 1.5zM7.5 4v10.5m5-9V16",
  target: "M10 16.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Zm0-3.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  wand: "M4 16 14.5 5.5M12.5 5.5l2 2M6 3.5V6M4.75 4.75h2.5M15.5 12v2.5m-1.25-1.25h2.5M10 2.8v1.4",
} as const;

export const WEB_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
  <meta name="color-scheme" content="dark light">
  <meta name="theme-color" content="#0b0c10">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <title>LocalHarness</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%238b5cf6'/%3E%3Cstop offset='1' stop-color='%2338bdf8'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='20' height='20' rx='5' fill='url(%23g)'/%3E%3Cpath d='M10 3.6 15.5 6.8v6.4L10 16.4 4.5 13.2V6.8z' fill='none' stroke='white' stroke-width='1.4'/%3E%3C/svg%3E">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="/styles.css">
</head>
<body data-ai-system="localharness" data-ai-interaction="true">
  <button id="sidebarReopen" class="sidebar-reopen" type="button" aria-controls="sidebar" aria-expanded="false" aria-label="Open sidebar" data-i18n-aria="openSidebar" data-i18n-title="openSidebar" title="Open sidebar">${icon(ICONS.menu)}</button>
  <div id="sidebarBackdrop" class="sidebar-backdrop"></div>
  <div class="app-shell">
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <svg class="brand-mark" viewBox="0 0 20 20" aria-hidden="true">${BRAND_PATHS}</svg>
        <div><strong>LocalHarness</strong><span id="surfaceMode">Private AI workspace</span></div>
        <button id="sidebarClose" class="sidebar-close" type="button" aria-label="Close sidebar" data-i18n-aria="closeSidebar" data-i18n-title="closeSidebar" title="Close sidebar">${icon(ICONS.close)}</button>
      </div>

      <button id="newChat" class="new-chat-button" type="button" title="Start a new chat (Ctrl+Shift+O)">${icon(ICONS.compose)}<span data-i18n="newChat">New chat</span><kbd>Ctrl ⇧ O</kbd></button>

      <label class="search-field">${icon(ICONS.search)}<input id="historySearch" type="search" autocomplete="off" spellcheck="false" placeholder="Search chats" data-i18n-placeholder="searchChats" aria-label="Search chats" data-i18n-aria="searchChats"></label>

      <section class="side-section history-section" aria-label="Chats">
        <div id="historyList" class="history-list"><p class="history-empty" data-i18n="noChats">No earlier chats yet.</p></div>
      </section>

      <section id="mirrorsPanel" class="side-section mirrors-section" aria-labelledby="mirrorsHeading" hidden>
        <h2 id="mirrorsHeading" class="mirrors-heading" data-i18n="otherDevices">Other devices</h2>
        <div id="mirrorsList" class="mirrors-list"></div>
      </section>

      <section id="artifactsPanel" class="side-section artifacts-section" aria-labelledby="artifactsHeading" hidden>
        <h2 id="artifactsHeading" class="artifacts-heading" data-i18n="artifacts">Artifacts</h2>
        <div id="artifactsList" class="artifacts-list"></div>
      </section>

      <div class="sidebar-footer">
        <button id="openSettings" class="quiet-button" type="button">${icon(ICONS.settings)}<span data-i18n="settings">Settings</span></button>
        <button id="diagnostics" class="quiet-button" type="button">${icon(ICONS.pulse)}<span data-i18n="diagnostics">Support report</span></button>
        <div class="privacy-note"><span class="privacy-dot"></span><span data-i18n="privacyNote">No telemetry · policy-gated tools</span></div>
      </div>
    </aside>

    <main class="chat-column">
      <div id="dropHint" class="drop-hint" role="status" hidden><div class="drop-card">${icon(ICONS.attach)}<span data-i18n="dropHint">Drop images or documents to attach</span></div></div>
      <header class="topbar">
        <div class="topbar-leading">
          <button id="sidebarToggle" class="sidebar-toggle" type="button" aria-controls="sidebar" aria-expanded="true" title="Hide sidebar">${icon(ICONS.menu)}</button>
          <div class="model-picker">
            <i id="connectionDot" class="status-dot" aria-hidden="true"></i>
            <div class="model-picker-text">
              <span class="model-select-wrap"><select id="profile" disabled aria-label="Model profile" data-i18n-aria="modelProfile"></select></span>
              <span id="sessionTitle" class="model-detail">Local assistant</span>
            </div>
          </div>
        </div>
        <div class="topbar-trailing">
          <div id="statusPills" class="status-pills"></div>
          <button id="contextMeter" class="context-meter" type="button" hidden></button>
          <button id="newChatTop" class="icon-button topbar-new" type="button" aria-label="New chat" data-i18n-aria="newChat" data-i18n-title="newChat" title="New chat">${icon(ICONS.compose)}</button>
          <span id="endpoint" class="endpoint" hidden>Connecting…</span>
        </div>
      </header>

      <div id="connectionBanner" class="connection-banner" hidden></div>
      <section id="log" class="conversation" aria-live="polite" aria-label="Conversation">
        <div id="welcome" class="welcome">
          <div class="welcome-mark"><svg viewBox="0 0 20 20" aria-hidden="true">${BRAND_PATHS}</svg></div>
          <p class="eyebrow" id="welcomeMode">Private AI workspace</p>
          <h2 id="welcomeTitle">How can I help?</h2>
          <p id="welcomeText">Ask anything, attach photos or documents, or dictate a message. Tools stay behind your permissions.</p>
          <p id="welcomeConfig" class="welcome-config" role="note" hidden></p>
          <div class="suggestions">
            <button type="button" data-prompt="Explain clearly and step by step: "><span class="suggestion-icon">${icon(ICONS.lightbulb)}</span><span class="suggestion-text"><strong>Explain a concept</strong><span>Clearly, step by step</span></span></button>
            <button type="button" data-prompt="Write a well-commented script that "><span class="suggestion-icon">${icon(ICONS.code)}</span><span class="suggestion-text"><strong>Write code</strong><span>A script, a function, a fix</span></span></button>
            <button type="button" data-prompt="Describe this image in detail."><span class="suggestion-icon">${icon(ICONS.image)}</span><span class="suggestion-text"><strong>Look at a photo</strong><span>Describe, read, compare</span></span></button>
            <button type="button" data-prompt="Create a well-structured Markdown document about "><span class="suggestion-icon">${icon(ICONS.document)}</span><span class="suggestion-text"><strong>Create a document</strong><span>A file you can download</span></span></button>
          </div>
        </div>
      </section>

      <footer class="composer-wrap">
        <button id="toBottom" class="to-bottom" type="button" hidden aria-label="Jump to newest message" data-i18n-aria="jumpToBottom">${icon(ICONS.arrowDown)}</button>
        <div class="composer">
          <div id="attachments" class="attachments"></div>
          <textarea id="prompt" rows="1" maxlength="32000" placeholder="Ask LocalHarness anything — /help lists the commands" enterkeyhint="send" aria-label="Message"></textarea>
          <div id="recordingBar" class="recording-bar" hidden>
            <span class="rec-dot" aria-hidden="true"></span>
            <canvas id="micLevel" class="mic-level" aria-hidden="true"></canvas>
            <span id="micState" class="mic-state" role="status" hidden></span>
            <button id="micCancel" class="icon-button" type="button" aria-label="Discard the recording" data-i18n-aria="cancelRecording" data-i18n-title="cancelRecording" title="Discard the recording">${icon(ICONS.close)}</button>
          </div>
          <div class="composer-actions">
            <div class="composer-tools">
              <button id="attach" class="icon-button" type="button" disabled title="Attach images or documents" data-i18n-title="attach" aria-label="Attach images or documents" data-i18n-aria="attach">${icon(ICONS.attach)}</button>
              <button id="imageMode" class="icon-button image-mode-button" type="button" hidden aria-pressed="false" title="Create or edit an image" data-i18n-title="imageMode" aria-label="Create or edit an image" data-i18n-aria="imageMode">${icon(ICONS.wand)}</button>
              <button id="mic" class="icon-button mic-button" type="button" hidden title="Dictate a message" aria-label="Dictate a message">
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="${ICONS.mic}" /></svg>
              </button>
              <input id="imageInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif,text/*,.md,.markdown,.txt,.log,.csv,.tsv,.json,.jsonl,.yaml,.yml,.toml,.ini,.cfg,.conf,.xml,.html,.css,.js,.ts,.tsx,.jsx,.py,.rb,.go,.rs,.java,.c,.h,.cpp,.cs,.php,.sh,.ps1,.sql" multiple hidden>
              <span id="composerHint">Enter to send · Shift+Enter for a new line · /help for commands</span>
            </div>
            <button id="stop" class="stop-button" type="button" hidden><span class="stop-square" aria-hidden="true"></span><span data-i18n="stop">Stop</span></button>
            <button id="send" class="send-button" type="button" disabled aria-label="Send message" data-i18n-aria="send">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="${ICONS.send}" /></svg>
            </button>
          </div>
        </div>
        <p class="disclaimer" data-i18n="disclaimer">Assistant messages marked AI are AI-generated and may be wrong. Review commands and verified changes before relying on them.</p>
      </footer>
    </main>
  </div>

  <dialog id="settingsDialog" class="settings-dialog" aria-labelledby="settingsTitle">
    <div class="dialog-head"><div><h2 id="settingsTitle" data-i18n="settings">Settings</h2></div><button id="closeSettings" class="icon-button" type="button" aria-label="Close" data-i18n-aria="close">${icon(ICONS.close)}</button></div>
    <div class="dialog-body">
      <section class="settings-group">
        <h3 data-i18n="appearance">Appearance</h3>
        <div class="field-row"><span class="field-label" data-i18n="theme">Theme</span>
          <div class="segmented" id="themeControl" role="group">
            <button type="button" data-value="auto" data-i18n="themeAuto">System</button>
            <button type="button" data-value="dark" data-i18n="themeDark">Dark</button>
            <button type="button" data-value="light" data-i18n="themeLight">Light</button>
          </div>
        </div>
        <div class="field-row"><span class="field-label" data-i18n="textSize">Text size</span>
          <div class="segmented" id="sizeControl" role="group">
            <button type="button" data-value="small" data-i18n="sizeSmall">Compact</button>
            <button type="button" data-value="medium" data-i18n="sizeMedium">Standard</button>
            <button type="button" data-value="large" data-i18n="sizeLarge">Large</button>
          </div>
        </div>
        <div class="field-row"><label class="field-label" for="languageSelect" data-i18n="language">Language</label>
          <select id="languageSelect" class="control">
            <option value="auto" data-i18n="languageAuto">Browser</option>
            <option value="it">Italiano</option>
            <option value="en">English</option>
          </select>
        </div>
        <div class="field-row"><span class="field-label" data-i18n="sendKey">Send with</span>
          <div class="segmented" id="sendKeyControl" role="group">
            <button type="button" data-value="enter" data-i18n="sendEnter">Enter</button>
            <button type="button" data-value="ctrl" data-i18n="sendCtrlEnter">Ctrl+Enter</button>
          </div>
        </div>
      </section>

      <section class="settings-group">
        <h3 data-i18n="voiceSection">Voice</h3>
        <div class="field-row"><label class="field-label" for="voiceEngineSelect" data-i18n="voiceEngine">Voice for answers</label>
          <select id="voiceEngineSelect" class="control">
            <option value="auto" data-i18n="voiceEngineAuto">Automatic</option>
            <option value="device" data-i18n="voiceEngineDevice">This device</option>
            <option value="off" data-i18n="voiceEngineOff">Off</option>
          </select>
        </div>
        <p class="hint" data-i18n="voiceEngineHint">Automatic uses the profile's speech service when it has one, otherwise a voice installed on this device. On-device voices never send the text anywhere.</p>
        <div class="field-row"><label class="field-label" for="autoplaySelect" data-i18n="autoplay">Read answers aloud</label>
          <select id="autoplaySelect" class="control">
            <option value="profile" data-i18n="autoplayProfile">Profile default</option>
            <option value="voice" data-i18n="autoplayVoice">When I dictate</option>
            <option value="always" data-i18n="autoplayAlways">Always</option>
            <option value="never" data-i18n="autoplayNever">Never</option>
          </select>
        </div>
        <div class="field-row"><label class="field-label" for="deviceVoiceSelect" data-i18n="deviceVoice">Device voice</label>
          <select id="deviceVoiceSelect" class="control"></select>
        </div>
        <div class="field-row"><label class="field-label" for="rateInput" data-i18n="speechRate">Speed</label>
          <span class="range-wrap"><input id="rateInput" type="range" min="0.7" max="1.5" step="0.05" value="1"><output id="rateValue">1.00×</output></span>
        </div>
        <div class="field-row"><span></span><button id="testVoice" class="secondary-button" type="button" data-i18n="testVoice">Try the voice</button></div>
        <label class="switch-row"><input id="autoSendInput" type="checkbox"><span class="switch" aria-hidden="true"></span><span><strong data-i18n="autoSendDictation">Send dictated messages automatically</strong><small data-i18n="autoSendDictationHint">Off by default: a dictated message waits in the box so you can fix the names the transcription gets wrong.</small></span></label>
      </section>

      <section class="settings-group" id="notifySection">
        <h3 data-i18n="notifySection">Notifications</h3>
        <p id="notifyStatus" class="hint" data-i18n="notifyIntro">A short notice on this device when a turn ends or asks for approval and no LocalHarness page is in view. It never carries text from the chat.</p>
        <div class="field-row"><span></span><span class="button-row"><button id="notifyEnable" class="secondary-button" type="button" data-i18n="notifyEnable" hidden>Enable on this device</button><button id="notifyDisable" class="secondary-button" type="button" data-i18n="notifyDisable" hidden>Turn off on this device</button><button id="notifyTest" class="secondary-button" type="button" data-i18n="notifyTest" hidden>Send a test</button></span></div>
        <div id="notifyDevices" class="device-list"></div>
      </section>

      <section class="settings-group">
        <h3 data-i18n="sessionSection">Session</h3>
        <div class="field-row"><label class="field-label" for="permissions" data-i18n="toolPermissions">Tool permissions</label>
          <select id="permissions" class="control" disabled>
            <option value="profile" data-i18n="permProfile">Profile: the profile's policy</option>
            <option value="ask" data-i18n="permAsk">Ask: before each write or command</option>
            <option value="allow" data-i18n="permAllow">Allow: approve for me in this chat</option>
            <option value="deny" data-i18n="permDeny">Deny: no writes, terminal, MCP or delegation</option>
          </select>
        </div>
        <div class="field-row"><label class="field-label" for="ssh" data-i18n="remoteTransports">Remote transports (SSH)</label>
          <select id="ssh" class="control" disabled>
            <option value="profile" data-i18n="sshProfile">Profile: the profile's policy</option>
            <option value="allow" data-i18n="sshAllow">Allow SSH</option>
            <option value="deny" data-i18n="sshBlock">Block SSH</option>
          </select>
        </div>
        <div id="policyList" class="policy-list"></div>
        <p id="sessionUsage" class="hint mono" hidden></p>
      </section>
    </div>
  </dialog>

  <dialog id="diagnosticDialog">
    <div class="dialog-head"><div><p class="eyebrow" data-i18n="redactedReport">Redacted report</p><h2 data-i18n="diagnostics">Support report</h2></div><button id="closeDiagnostics" class="icon-button" type="button" aria-label="Close" data-i18n-aria="close">${icon(ICONS.close)}</button></div>
    <pre id="diagnosticText">Preparing report…</pre>
    <div class="dialog-actions"><button id="copyDiagnostics" class="primary-button" type="button" data-i18n="copyReport">Copy report</button></div>
  </dialog>

  <dialog id="mirrorDialog" class="mirror-dialog" aria-labelledby="mirrorDialogTitle">
    <div class="dialog-head"><div><p class="eyebrow" data-i18n="mirrorCopyFrom">Copy from another machine</p><h2 id="mirrorDialogTitle">Other devices</h2></div><button id="closeMirror" class="icon-button" type="button" aria-label="Close" data-i18n-aria="close">${icon(ICONS.close)}</button></div>
    <p id="mirrorMeta" class="mirror-meta"></p>
    <div id="mirrorLog" class="mirror-log" aria-live="polite"></div>
    <form id="mirrorSendForm" class="mirror-send">
      <textarea id="mirrorInput" class="mirror-input" rows="2" autocomplete="off" data-i18n-placeholder="mirrorInputPlaceholder" placeholder="Leave a message for the machine running this chat" aria-label="Message for the owner of this chat" data-i18n-aria="mirrorInputLabel"></textarea>
      <div class="mirror-send-row">
        <p id="mirrorSendState" class="mirror-send-state" aria-live="polite"></p>
        <button id="mirrorSend" class="primary-button" type="submit" data-i18n="mirrorSend">Send</button>
      </div>
    </form>
    <p class="mirror-hint" data-i18n="mirrorSteerHint">Nothing runs from here: answers, approvals and tools stay on that machine. A message you leave waits there for whoever is at its keyboard, and is sent only if they choose to.</p>
  </dialog>

  <dialog id="lightbox" class="lightbox" aria-label="Image preview" data-i18n-aria="imagePreview"><img id="lightboxImage" alt=""></dialog>
  <div id="toasts" class="toast-stack" aria-live="assertive"></div>
  <script src="/client.js" defer></script>
</body>
</html>`;

export const WEB_STYLES = `
:root {
  color-scheme: dark;
  --bg: #0b0c10;
  --sidebar: #0e0f14;
  --surface: #15161d;
  --surface-2: #1c1e27;
  --surface-3: #262939;
  --line: rgba(255, 255, 255, .07);
  --line-strong: rgba(255, 255, 255, .13);
  --text: #ececf2;
  --text-2: #c4c6d2;
  --muted: #8e91a4;
  --dim: #626578;
  --accent: #8b7cff;
  --accent-rgb: 139, 124, 255;
  --accent-text: #b9b0ff;
  --gradient: linear-gradient(135deg, #8b5cf6 0%, #6366f1 48%, #38bdf8 100%);
  --user-bubble: #1f2131;
  --topbar-bg: rgba(11, 12, 16, .78);
  --code-bg: #0d0e13;
  --code-head: #13141b;
  --danger: #ff6b76;
  --danger-rgb: 255, 107, 118;
  --warning: #f7c35f;
  --warning-rgb: 247, 195, 95;
  --success: #4ade80;
  --success-rgb: 74, 222, 128;
  --info: #60a5fa;
  --shadow: 0 18px 50px rgba(0, 0, 0, .38);
  --text-size: 15px;
  --mono: ui-monospace, "SF Mono", "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace;
  --tok-comment: #6b7089;
  --tok-string: #a3dca4;
  --tok-number: #f5a97f;
  --tok-keyword: #c4a7ff;
  --tok-type: #ffd580;
  --tok-builtin: #7dcfff;
  --tok-function: #82aaff;
  --tok-property: #7fdbca;
  --tok-variable: #ffb86c;
  --tok-operator: #89ddff;
  --tok-tag: #ff7a93;
  --tok-attr: #ffd580;
  --tok-meta: #89ddff;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #ffffff;
  --sidebar: #f6f6f9;
  --surface: #ffffff;
  --surface-2: #f1f2f6;
  --surface-3: #e5e7ee;
  --line: rgba(15, 18, 30, .08);
  --line-strong: rgba(15, 18, 30, .14);
  --text: #16171e;
  --text-2: #3b3e4b;
  --muted: #6b6e7e;
  --dim: #9a9cac;
  --accent: #6d5dfc;
  --accent-rgb: 109, 93, 252;
  --accent-text: #5b4ae6;
  --user-bubble: #f0f1f7;
  --topbar-bg: rgba(255, 255, 255, .82);
  --code-bg: #f7f8fb;
  --code-head: #eff0f5;
  --danger: #dc3545;
  --danger-rgb: 220, 53, 69;
  --warning: #b7791f;
  --warning-rgb: 183, 121, 31;
  --success: #16a34a;
  --success-rgb: 22, 163, 74;
  --info: #2563eb;
  --shadow: 0 14px 40px rgba(20, 22, 40, .1);
  --tok-comment: #8a8fa3;
  --tok-string: #1a7f37;
  --tok-number: #b35900;
  --tok-keyword: #7c3aed;
  --tok-type: #9a6700;
  --tok-builtin: #0969da;
  --tok-function: #3b5bdb;
  --tok-property: #0e7490;
  --tok-variable: #c2410c;
  --tok-operator: #0550ae;
  --tok-tag: #cf222e;
  --tok-attr: #9a6700;
  --tok-meta: #0550ae;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]):not([data-theme="light"]) {
    color-scheme: light;
    --bg: #ffffff;
    --sidebar: #f6f6f9;
    --surface: #ffffff;
    --surface-2: #f1f2f6;
    --surface-3: #e5e7ee;
    --line: rgba(15, 18, 30, .08);
    --line-strong: rgba(15, 18, 30, .14);
    --text: #16171e;
    --text-2: #3b3e4b;
    --muted: #6b6e7e;
    --dim: #9a9cac;
    --accent: #6d5dfc;
    --accent-rgb: 109, 93, 252;
    --accent-text: #5b4ae6;
    --user-bubble: #f0f1f7;
    --topbar-bg: rgba(255, 255, 255, .82);
    --code-bg: #f7f8fb;
    --code-head: #eff0f5;
  }
}
:root[data-size="small"] { --text-size: 14px; }
:root[data-size="large"] { --text-size: 16.5px; }

* { box-sizing: border-box; }
/* The page hides and shows controls with the hidden attribute, and most of them
   carry their own display rule (grid, flex). A display rule in this sheet beats
   the browser's [hidden] rule, so without this line a hidden control stayed on
   screen: the microphone on a profile with no transcription, Send beside Stop
   while a turn runs, an answer's actions while it is still being written. */
[hidden] { display: none !important; }
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
html { -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
body {
  background:
    radial-gradient(1200px 520px at 70% -12%, rgba(var(--accent-rgb), .07), transparent 60%),
    var(--bg);
  color: var(--text);
  font-size: 14px;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
button, textarea, select, input { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled, select:disabled { cursor: default; opacity: .45; }
:focus-visible { outline: 2px solid rgba(var(--accent-rgb), .8); outline-offset: 2px; border-radius: 8px; }
.icon { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
kbd { font-family: var(--mono); font-size: 10px; color: var(--dim); border: 1px solid var(--line-strong); border-bottom-width: 2px; border-radius: 5px; padding: 1px 5px; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: var(--surface-3); border-radius: 10px; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-track { background: transparent; }

/* ── shell ─────────────────────────────────────────────────────────────── */
.app-shell { display: grid; grid-template-columns: 280px minmax(0, 1fr); height: 100vh; height: 100dvh; transition: grid-template-columns .2s ease; }
.sidebar {
  width: 280px;
  min-width: 0;
  padding: 14px 12px 12px;
  background: var(--sidebar);
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
  transition: transform .2s ease, opacity .18s ease;
}
body.sidebar-collapsed .app-shell { grid-template-columns: 0 minmax(0, 1fr); }
body.sidebar-collapsed .sidebar { transform: translateX(-100%); opacity: 0; pointer-events: none; padding-left: 0; padding-right: 0; border-right: 0; }
.sidebar-backdrop { display: none; }
.brand { display: flex; align-items: center; gap: 10px; padding: 4px 6px 8px; }
.brand-mark { width: 30px; height: 30px; flex: none; padding: 5px; border-radius: 10px; background: var(--gradient); fill: none; stroke: #fff; stroke-width: 1.35; box-shadow: 0 6px 18px rgba(var(--accent-rgb), .35); }
.brand-mark circle { fill: #fff; stroke: none; }
.brand div { display: grid; line-height: 1.2; min-width: 0; }
.brand strong { letter-spacing: -.02em; font-size: 15.5px; }
.brand span { color: var(--muted); font-size: 11.5px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sidebar-close { margin-left: auto; display: grid; place-items: center; width: 30px; height: 30px; flex: none; border: 0; border-radius: 9px; background: transparent; color: var(--muted); }
.sidebar-close:hover { background: var(--surface-2); color: var(--text); }
.new-chat-button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px 12px; border: 1px solid var(--line-strong); border-radius: 12px; background: var(--surface); font-size: 13.5px; font-weight: 600; text-align: left; transition: background .15s, border-color .15s; }
.new-chat-button:hover:not(:disabled) { background: var(--surface-2); border-color: rgba(var(--accent-rgb), .45); }
.new-chat-button kbd { margin-left: auto; }
.search-field { position: relative; display: block; }
.search-field .icon { position: absolute; left: 11px; top: 50%; transform: translateY(-50%); width: 15px; height: 15px; color: var(--dim); pointer-events: none; }
.search-field input { width: 100%; padding: 8px 10px 8px 33px; border: 1px solid var(--line); border-radius: 10px; background: transparent; font-size: 13px; outline: none; }
.search-field input:focus { border-color: rgba(var(--accent-rgb), .55); background: var(--surface); }
.side-section { display: grid; gap: 8px; min-width: 0; }
.history-section { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.history-list { flex: 1; min-height: 0; overflow-y: auto; margin: 0 -4px; padding: 0 4px 8px; display: flex; flex-direction: column; gap: 1px; }
.history-empty { margin: 0; color: var(--dim); font-size: 12.5px; padding: 8px; }
.artifacts-section { border-top: 1px solid var(--line); padding: 8px 0; gap: 2px; }
.artifacts-section[hidden] { display: none; }
.artifacts-heading, .mirrors-heading { margin: 0; padding: 0 8px 4px; font-size: 11.5px; font-weight: 600; color: var(--dim); text-transform: uppercase; letter-spacing: .04em; }
.mirrors-section { border-top: 1px solid var(--line); padding: 8px 0; gap: 2px; }
.mirrors-section[hidden] { display: none; }
.mirrors-list { display: flex; flex-direction: column; gap: 1px; max-height: 26vh; overflow-y: auto; }
.mirror-item { display: flex; align-items: center; gap: 8px; border: 0; border-radius: 10px; padding: 7px 8px; background: transparent; text-align: left; min-width: 0; color: inherit; transition: background .12s; }
.mirror-item:hover { background: var(--surface-2); }
.mirror-item .mirror-text { display: grid; gap: 2px; min-width: 0; flex: 1; }
.mirror-item .mirror-title { color: var(--text); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mirror-item .mirror-when { color: var(--dim); font-size: 11px; }
.mirror-badge { flex: none; max-width: 42%; display: inline-block; border: 1px solid var(--line-strong); border-radius: 999px; padding: 1px 7px; font-size: 10.5px; font-weight: 650; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mirror-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dim); }
.mirror-dot.live { background: #35c07a; box-shadow: 0 0 0 3px rgba(53, 192, 122, .16); }
.artifacts-list { display: flex; flex-direction: column; gap: 1px; max-height: 30vh; overflow-y: auto; }
.artifact-link { display: grid; gap: 1px; padding: 6px 8px; border-radius: 8px; color: inherit; text-decoration: none; font-size: 13px; min-width: 0; }
.artifact-link:hover { background: var(--surface-2); }
.artifact-link.unavailable { opacity: .65; cursor: default; }
.artifact-link .artifact-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.artifact-link small { color: var(--dim); font-size: 11.5px; }
.history-group-label { padding: 14px 10px 5px; color: var(--dim); font-size: 11px; font-weight: 650; letter-spacing: .02em; }
.history-group-label:first-child { padding-top: 4px; }
.history-item { display: flex; align-items: center; gap: 6px; border: 0; border-radius: 10px; padding: 8px 8px 8px 10px; background: transparent; text-align: left; min-width: 0; transition: background .12s; }
.history-item:hover { background: var(--surface-2); }
.history-item.current { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--accent); }
.history-item .history-text { display: grid; gap: 2px; min-width: 0; flex: 1; }
.history-item .history-title { color: var(--text); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.history-item .history-when { color: var(--dim); font-size: 11px; }
.history-delete { flex: none; display: grid; place-items: center; border: 0; border-radius: 7px; background: transparent; color: var(--dim); padding: 4px; opacity: 0; }
.history-delete .icon { width: 15px; height: 15px; }
.history-item:hover .history-delete, .history-item:focus-within .history-delete { opacity: 1; }
.history-delete:hover { background: rgba(var(--danger-rgb), .12); color: var(--danger); }
.sidebar-footer { display: grid; gap: 2px; border-top: 1px solid var(--line); padding-top: 8px; }
.quiet-button { display: flex; align-items: center; gap: 10px; border: 0; background: transparent; color: var(--text-2); text-align: left; padding: 8px 10px; border-radius: 10px; font-size: 13px; }
.quiet-button:hover { background: var(--surface-2); color: var(--text); }
.quiet-button .icon { width: 17px; height: 17px; color: var(--muted); }
.privacy-note { display: flex; align-items: center; gap: 7px; color: var(--dim); padding: 8px 10px 2px; font-size: 11px; }
.privacy-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--success); box-shadow: 0 0 8px rgba(var(--success-rgb), .7); flex: none; }

/*
 * Four rows, and each child names the one it belongs to.
 *
 * The placement is explicit because the connection banner is hidden — and so
 * not a grid item — for all the time the host is reachable. Left to automatic
 * placement, the three remaining children each slide up a row: the conversation
 * lands on the auto track and grows to the height of the whole transcript, and
 * the composer is pushed past the bottom of a page that cannot scroll. That is
 * the "the box I type in disappeared" defect, and it came and went with the
 * banner.
 */
.chat-column { min-width: 0; height: 100vh; height: 100dvh; display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; position: relative; }
.chat-column > .topbar { grid-row: 1; }
.chat-column > .connection-banner { grid-row: 2; }
.chat-column > .conversation { grid-row: 3; }
.chat-column > .composer-wrap { grid-row: 4; }
.drop-hint { position: absolute; inset: 12px; z-index: 30; display: grid; place-items: center; pointer-events: none; border: 2px dashed rgba(var(--accent-rgb), .7); border-radius: 22px; background: rgba(11, 12, 16, .82); backdrop-filter: blur(6px); color: var(--text); }
.drop-hint[hidden] { display: none; }
.drop-card { display: grid; justify-items: center; gap: 12px; font-size: 15px; font-weight: 650; }
.drop-card .icon { width: 36px; height: 36px; color: var(--accent-text); }

/* ── top bar ───────────────────────────────────────────────────────────── */
.topbar { min-height: 58px; padding: 8px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 1px solid var(--line); background: var(--topbar-bg); backdrop-filter: saturate(160%) blur(18px); -webkit-backdrop-filter: saturate(160%) blur(18px); position: relative; z-index: 4; }
.topbar-leading { display: flex; align-items: center; gap: 10px; min-width: 0; }
.topbar-trailing { display: flex; align-items: center; gap: 8px; flex: none; }
.sidebar-toggle { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border: 0; border-radius: 10px; background: transparent; color: var(--muted); }
.sidebar-toggle:hover { background: var(--surface-2); color: var(--text); }
.sidebar-reopen { display: none; }
.model-picker { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 4px 10px 4px 6px; border-radius: 12px; }
.model-picker:hover { background: var(--surface-2); }
.model-picker-text { display: grid; min-width: 0; line-height: 1.25; }
.model-select-wrap { position: relative; display: inline-flex; align-items: center; min-width: 0; }
.model-select-wrap::after { content: ""; position: absolute; right: 3px; top: 50%; width: 6px; height: 6px; border-right: 1.7px solid var(--muted); border-bottom: 1.7px solid var(--muted); transform: translateY(-75%) rotate(45deg); pointer-events: none; }
.model-select-wrap select { appearance: none; -webkit-appearance: none; border: 0; outline: 0; background: transparent; font-size: 15px; font-weight: 700; letter-spacing: -.01em; padding: 1px 20px 1px 0; min-width: 0; max-width: 42vw; text-overflow: ellipsis; cursor: pointer; }
.model-select-wrap select:disabled { opacity: 1; cursor: default; }
select option { background: var(--surface); color: var(--text); }
.model-detail { font-size: 11.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; background: var(--warning); box-shadow: 0 0 0 3px rgba(var(--warning-rgb), .16); transition: background .3s, box-shadow .3s; }
.status-dot.online { background: var(--success); box-shadow: 0 0 0 3px rgba(var(--success-rgb), .16); }
.status-dot.offline { background: var(--danger); box-shadow: 0 0 0 3px rgba(var(--danger-rgb), .16); }
.status-pills { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
.chip, .policy-list span { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--text-2); font-size: 11.5px; font-weight: 560; white-space: nowrap; }
.chip .icon { width: 13px; height: 13px; }
.chip.good { color: var(--accent-text); border-color: rgba(var(--accent-rgb), .3); background: rgba(var(--accent-rgb), .08); }
.chip.warn { color: var(--warning); border-color: rgba(var(--warning-rgb), .32); background: rgba(var(--warning-rgb), .07); }
.context-meter { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 9px 0 6px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--text-2); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.context-meter[hidden] { display: none; }
.context-meter svg { width: 16px; height: 16px; transform: rotate(-90deg); }
.context-meter circle { fill: none; stroke-width: 3; }
.context-meter .track { stroke: var(--line-strong); }
.context-meter .fill { stroke: var(--accent); stroke-linecap: round; transition: stroke-dashoffset .5s ease; }
.context-meter.high .fill { stroke: var(--warning); }
.context-meter.full .fill { stroke: var(--danger); }
.endpoint[hidden] { display: none; }
.connection-banner { padding: 9px 20px; color: var(--danger); background: rgba(var(--danger-rgb), .07); border-bottom: 1px solid rgba(var(--danger-rgb), .16); font-size: 12.5px; text-align: center; }
.icon-button { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; flex: none; border: 0; border-radius: 10px; background: transparent; color: var(--muted); transition: background .12s, color .12s; }
.icon-button:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
/* Pressed, the control says which service the composer is addressed to: it has
   to read as a state, not as a button that was hovered. */
.image-mode-button[aria-pressed="true"] { background: rgba(var(--accent-rgb), .16); color: var(--accent-text); box-shadow: inset 0 0 0 1px rgba(var(--accent-rgb), .45); }
.image-mode-button.unavailable { color: var(--warning); }
.composer.image-mode { border-color: rgba(var(--accent-rgb), .55); }
.topbar-new { display: none; }
body.sidebar-collapsed .topbar-new { display: grid; }

/* ── conversation ──────────────────────────────────────────────────────── */
/* Deliberately NOT scroll-behavior: smooth. Tail-following assigns scrollTop on
   every delta and re-reads the position in a scroll listener; with an animated
   scroll every intermediate frame reports "not at the bottom", the listener
   concludes the reader scrolled away, and the log stops following mid-answer. */
.conversation { overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; -webkit-overflow-scrolling: touch; padding: 30px max(20px, calc((100% - 820px) / 2)) 36px; scrollbar-width: thin; scrollbar-color: var(--surface-3) transparent; }
.welcome { max-width: 720px; margin: clamp(28px, 11vh, 120px) auto 0; text-align: center; animation: rise .35s ease both; }
.welcome[hidden] { display: none; }
.welcome-mark { width: 58px; height: 58px; margin: 0 auto 18px; border-radius: 19px; display: grid; place-items: center; background: var(--gradient); box-shadow: 0 14px 40px rgba(var(--accent-rgb), .38); }
.welcome-mark svg { width: 34px; height: 34px; fill: none; stroke: #fff; stroke-width: 1.3; }
.welcome-mark circle { fill: #fff; stroke: none; }
.eyebrow { margin: 0; color: var(--muted); text-transform: uppercase; letter-spacing: .14em; font-size: 10.5px; font-weight: 700; }
.welcome h2 { margin: 10px 0 10px; font-size: clamp(28px, 4.4vw, 42px); line-height: 1.12; letter-spacing: -.04em; font-weight: 700; }
.welcome > p:not(.eyebrow) { max-width: 520px; margin: 0 auto; color: var(--muted); font-size: 14.5px; line-height: 1.6; }
.welcome > p.welcome-config { margin: 14px auto 0; padding: 8px 12px; border-radius: 10px; color: var(--text); background: rgba(var(--warning-rgb), .12); border: 1px solid rgba(var(--warning-rgb), .32); font-size: 13px; }
.welcome > p.welcome-config[hidden] { display: none; }
.suggestions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 30px; text-align: left; }
.suggestions button { display: flex; align-items: flex-start; gap: 12px; padding: 14px; text-align: left; border: 1px solid var(--line); border-radius: 16px; background: var(--surface); color: var(--text); transition: border-color .15s, background .15s, transform .15s; }
.suggestions button:hover { border-color: rgba(var(--accent-rgb), .45); background: var(--surface-2); transform: translateY(-1px); }
.suggestions button[hidden] { display: none; }
.suggestion-icon { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 11px; background: rgba(var(--accent-rgb), .12); color: var(--accent-text); }
.suggestion-text { display: grid; justify-items: start; gap: 2px; min-width: 0; text-align: left; }
.suggestion-text strong { font-size: 13.5px; font-weight: 650; }
.suggestion-text span { font-size: 12.5px; color: var(--muted); }

.turn { display: grid; grid-template-columns: 30px minmax(0, 1fr); gap: 14px; margin: 0 0 26px; animation: rise .22s ease both; }
.turn.user { grid-template-columns: minmax(0, 1fr); justify-items: end; }
.avatar { width: 30px; height: 30px; border-radius: 10px; display: grid; place-items: center; background: var(--gradient); color: #fff; box-shadow: 0 5px 16px rgba(var(--accent-rgb), .3); }
.avatar svg { width: 19px; height: 19px; fill: none; stroke: #fff; stroke-width: 1.35; }
.avatar svg circle { fill: #fff; stroke: none; }
.turn-body { min-width: 0; display: flex; flex-direction: column; gap: 12px; }
.turn-meta { display: flex; align-items: center; gap: 8px; min-height: 30px; font-size: 13px; font-weight: 650; color: var(--text); margin-bottom: -6px; }
.ai-badge { font-size: 9.5px; font-weight: 800; letter-spacing: .08em; padding: 2px 6px; border-radius: 6px; background: rgba(var(--accent-rgb), .14); color: var(--accent-text); }
.user-body { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; max-width: min(85%, 660px); min-width: 0; }
.bubble { background: var(--user-bubble); border: 1px solid var(--line); border-radius: 20px 20px 6px 20px; padding: 10px 16px; font-size: var(--text-size); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); }
.image-gallery { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.image-gallery button { padding: 0; border: 0; background: transparent; border-radius: 14px; overflow: hidden; }
.image-gallery img { display: block; width: 168px; height: 124px; object-fit: cover; border-radius: 14px; border: 1px solid var(--line-strong); transition: transform .15s; }
.image-gallery button:hover img { transform: scale(1.02); }
/* A picture the image service made. Sized by the turn's width rather than fixed
   like a thumbnail: it is the answer, not an attachment to one. */
.picture { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin: 2px 0 4px; }
.picture-open { padding: 0; border: 0; background: transparent; border-radius: 16px; overflow: hidden; max-width: min(100%, 520px); }
.picture-open img { display: block; max-width: 100%; height: auto; max-height: 62vh; border-radius: 16px; border: 1px solid var(--line-strong); background: var(--surface); }
.picture-pending { display: inline-flex; align-items: center; gap: 10px; color: var(--muted); font-size: 13px; }
.picture-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.picture-actions a, .picture-actions button { display: inline-flex; align-items: center; gap: 6px; border: 1px solid rgba(var(--accent-rgb), .3); border-radius: 9px; padding: 6px 10px; color: var(--accent-text); background: rgba(var(--accent-rgb), .07); font-size: 12px; font-weight: 600; text-decoration: none; }
.picture-actions a:hover, .picture-actions button:hover:not(:disabled) { border-color: rgba(var(--accent-rgb), .55); background: rgba(var(--accent-rgb), .12); }
.picture-actions .icon { width: 14px; height: 14px; }
.picture-meta { color: var(--dim); font-size: 11.5px; margin-left: 4px; }
.picture-ai { display: inline-flex; align-items: center; border: 1px solid var(--line-strong); border-radius: 9px; padding: 5px 9px; color: var(--muted); font-size: 11.5px; font-weight: 600; }

.markdown { font-size: var(--text-size); line-height: 1.72; color: var(--text); overflow-wrap: anywhere; min-width: 0; }
.markdown > :first-child { margin-top: 0; }
.markdown > :last-child { margin-bottom: 0; }
.markdown p { margin: 0 0 .85em; }
.markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 { margin: 1.35em 0 .5em; line-height: 1.3; font-weight: 700; letter-spacing: -.015em; color: var(--text); }
.markdown h1 { font-size: 1.45em; }
.markdown h2 { font-size: 1.28em; }
.markdown h3 { font-size: 1.13em; }
.markdown h4 { font-size: 1.02em; }
.markdown h5, .markdown h6 { font-size: .95em; color: var(--text-2); }
.markdown ul, .markdown ol { margin: 0 0 .9em; padding-left: 1.55em; }
.markdown li { margin: .28em 0; }
.markdown li::marker { color: var(--muted); }
.markdown li > ul, .markdown li > ol { margin: .25em 0 .25em; }
.markdown ul.task-list { list-style: none; padding-left: .2em; }
.markdown li.task { display: flex; align-items: baseline; gap: .6em; }
.task-box { position: relative; width: 15px; height: 15px; flex: none; border: 1.5px solid var(--muted); border-radius: 4px; transform: translateY(2px); }
.task-box.checked { background: var(--accent); border-color: var(--accent); }
.task-box.checked::after { content: ""; position: absolute; left: 4px; top: 1px; width: 4px; height: 8px; border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg); }
.markdown blockquote { margin: 0 0 .9em; padding: .5em 1em; border-left: 3px solid rgba(var(--accent-rgb), .65); border-radius: 0 12px 12px 0; background: rgba(var(--accent-rgb), .06); color: var(--text-2); }
.markdown blockquote > :last-child { margin-bottom: 0; }
.markdown hr { border: 0; height: 1px; background: var(--line-strong); margin: 1.5em 0; }
.markdown a { color: var(--accent-text); text-decoration: underline; text-decoration-color: rgba(var(--accent-rgb), .45); text-underline-offset: 3px; }
.markdown a:hover { text-decoration-color: currentColor; }
.markdown strong { font-weight: 700; }
.markdown del { color: var(--muted); }
.inline-code { font-family: var(--mono); font-size: .86em; padding: .14em .4em; border: 1px solid var(--line); border-radius: 6px; background: var(--surface-2); }
.math-inline { font-family: var(--mono); font-size: .9em; color: var(--accent-text); }
.math-block { margin: 0 0 1em; padding: 12px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); overflow-x: auto; text-align: center; }
.math-block code { font-family: var(--mono); font-size: .9em; white-space: pre; color: var(--text-2); }
.table-wrap { margin: 0 0 1em; overflow-x: auto; border: 1px solid var(--line-strong); border-radius: 12px; }
.markdown table { width: 100%; border-collapse: collapse; font-size: .92em; line-height: 1.5; }
.markdown th, .markdown td { padding: 9px 13px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); overflow-wrap: break-word; min-width: 4.5em; }
.markdown th { background: var(--surface-2); font-weight: 650; white-space: nowrap; }
.markdown tbody tr:last-child td { border-bottom: 0; }
.markdown tbody tr:hover td { background: rgba(var(--accent-rgb), .035); }
.markdown .align-center { text-align: center; }
.markdown .align-right { text-align: right; }

.code-block { margin: 0 0 1em; border: 1px solid var(--line-strong); border-radius: 14px; overflow: hidden; background: var(--code-bg); }
.code-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 6px 5px 14px; background: var(--code-head); border-bottom: 1px solid var(--line); }
.code-lang { font-family: var(--mono); font-size: 11.5px; color: var(--muted); }
.code-copy { display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font-size: 12px; padding: 5px 9px; }
.code-copy:hover { background: var(--surface-2); color: var(--text); }
.code-copy.done { color: var(--success); }
.code-copy .icon { width: 14px; height: 14px; }
.code-block pre { margin: 0; padding: 14px 16px; overflow-x: auto; font: 13px/1.62 var(--mono); color: var(--text-2); white-space: pre; tab-size: 4; }
.code-block.streaming pre { border-bottom: 2px solid rgba(var(--accent-rgb), .35); }
.tok-comment { color: var(--tok-comment); font-style: italic; }
.tok-string { color: var(--tok-string); }
.tok-number { color: var(--tok-number); }
.tok-keyword { color: var(--tok-keyword); }
.tok-type { color: var(--tok-type); }
.tok-builtin { color: var(--tok-builtin); }
.tok-function { color: var(--tok-function); }
.tok-property { color: var(--tok-property); }
.tok-variable { color: var(--tok-variable); }
.tok-operator { color: var(--tok-operator); }
.tok-tag { color: var(--tok-tag); }
.tok-attr { color: var(--tok-attr); }
.tok-meta { color: var(--tok-meta); }
.tok-inserted { color: var(--success); background: rgba(var(--success-rgb), .08); display: inline-block; width: 100%; }
.tok-deleted { color: var(--danger); background: rgba(var(--danger-rgb), .08); display: inline-block; width: 100%; }

.message-actions { display: flex; align-items: center; gap: 2px; margin-top: -4px; opacity: 0; transition: opacity .15s; }
.turn:hover .message-actions, .turn:focus-within .message-actions, .turn.latest .message-actions { opacity: 1; }
.action-button { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--muted); }
.action-button:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.action-button.done { color: var(--success); }
.action-button .icon { width: 16px; height: 16px; }
.action-button[hidden] { display: none; }
/* Speaking is a state rather than a decoration, so it survives without a hover:
   the question it answers is "is this the thing making that noise?", and it is
   asked from across a room, by someone who is not pointing at the screen. */
.speak-button.speaking { opacity: 1; color: var(--accent-text); background: rgba(var(--accent-rgb), .14); animation: speak-pulse 1.6s ease-in-out infinite; }
.turn:has(.speak-button.speaking) .message-actions { opacity: 1; }
@keyframes speak-pulse { 50% { opacity: .5; } }

.thought { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); overflow: hidden; }
.thought summary { list-style: none; cursor: pointer; user-select: none; display: flex; align-items: center; gap: 8px; padding: 9px 12px; color: var(--muted); font-size: 12.5px; font-weight: 600; }
.thought summary::-webkit-details-marker { display: none; }
.thought summary::after { content: ""; margin-left: auto; width: 6px; height: 6px; border-right: 1.6px solid currentColor; border-bottom: 1.6px solid currentColor; transform: rotate(45deg); transition: transform .15s; }
.thought[open] summary::after { transform: rotate(225deg); }
.thought-spark { width: 16px; height: 16px; color: var(--accent-text); }
.thought.live .thought-label { background: linear-gradient(90deg, var(--muted) 0%, var(--text) 50%, var(--muted) 100%); background-size: 200% 100%; -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer 1.8s linear infinite; }
.thought div { padding: 0 14px 12px; max-height: 340px; overflow-y: auto; color: var(--muted); font-size: 12.5px; line-height: 1.62; white-space: pre-wrap; overflow-wrap: anywhere; }
@keyframes shimmer { to { background-position: -200% 0; } }

.event-note { display: flex; align-items: flex-start; gap: 8px; padding: 7px 11px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--muted); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.conversation > .event-note { margin: 0 0 18px 44px; }
.event-note.warning { color: var(--warning); border-color: rgba(var(--warning-rgb), .28); background: rgba(var(--warning-rgb), .06); }
.event-note.error { color: var(--danger); border-color: rgba(var(--danger-rgb), .3); background: rgba(var(--danger-rgb), .06); }
.event-note.context-handoff { border-style: dashed; color: var(--text); }
.event-note.command { display: block; white-space: pre-wrap; font-family: var(--mono, ui-monospace, monospace); color: var(--text, inherit); }

.tool-card { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); overflow: hidden; }
.tool-card.success { border-color: rgba(var(--success-rgb), .22); }
.tool-card.failed, .tool-card.denied { border-color: rgba(var(--danger-rgb), .28); }
.tool-head { display: flex; align-items: center; gap: 10px; padding: 8px 10px; font-size: 13px; min-width: 0; }
.tool-icon { display: grid; place-items: center; width: 26px; height: 26px; flex: none; border-radius: 8px; background: var(--surface-2); color: var(--accent-text); font-size: 12px; }
.tool-head strong { min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tool-state { margin-left: auto; flex: none; padding: 3px 9px; border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 11px; font-weight: 650; }
.tool-card.running .tool-state { color: var(--info); }
.tool-card.success .tool-state { color: var(--success); background: rgba(var(--success-rgb), .1); }
.tool-card.failed .tool-state, .tool-card.denied .tool-state { color: var(--danger); background: rgba(var(--danger-rgb), .1); }
.tool-details { border-top: 1px solid var(--line); }
.tool-details summary { padding: 7px 12px; cursor: pointer; color: var(--muted); font-size: 11.5px; }
.tool-details pre { margin: 0; padding: 0 12px 12px; max-height: 260px; overflow: auto; color: var(--text-2); white-space: pre-wrap; font: 11.5px/1.55 var(--mono); }
/* Live output from a running tool: one line, replaced in place and removed when
   the call ends. It is a ticker, not a record — the authoritative output reaches
   the transcript through the tool result. */
.tool-ticker { padding: 0 12px 10px 48px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; font: 11.5px/1.5 var(--mono); }
.artifact-links { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px 11px 48px; }
.artifact-links a { display: inline-flex; align-items: center; gap: 6px; border: 1px solid rgba(var(--accent-rgb), .3); border-radius: 9px; padding: 6px 10px; color: var(--accent-text); background: rgba(var(--accent-rgb), .07); font-size: 12px; font-weight: 600; text-decoration: none; }
.artifact-links a:hover { border-color: rgba(var(--accent-rgb), .55); background: rgba(var(--accent-rgb), .12); }
.decision-card { border: 1px solid rgba(var(--warning-rgb), .32); border-radius: 12px; background: rgba(var(--warning-rgb), .05); padding: 12px 14px; }
.tool-card .decision-card { border-width: 1px 0 0; border-radius: 0; }
.decision-card strong { display: block; color: var(--warning); font-size: 13px; margin-bottom: 8px; }
.decision-card pre { margin: 0 0 12px; color: var(--text-2); white-space: pre-wrap; font: 11.5px/1.55 var(--mono); max-height: 200px; overflow: auto; }
.decision-card.consult-preview pre { max-height: 60vh; word-break: break-all; }
.decision-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.decision-actions button, .primary-button, .secondary-button { border: 1px solid var(--line-strong); border-radius: 10px; background: var(--surface-2); color: var(--text); padding: 8px 14px; font-size: 13px; font-weight: 600; }
.decision-actions button:hover:not(:disabled), .secondary-button:hover { background: var(--surface-3); }
.decision-actions button.primary, .primary-button { background: var(--gradient); border-color: transparent; color: #fff; box-shadow: 0 6px 18px rgba(var(--accent-rgb), .3); }
.metric-row { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--dim); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.metric-row span { display: inline-flex; align-items: center; gap: 6px; }
.metric-row .active { color: var(--accent-text); }
.metric-row .active::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: blink 1.2s ease-in-out infinite; }
@keyframes blink { 50% { opacity: .3; } }
.plan-card { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); padding: 11px 14px; }
.plan-card strong { font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); }
.plan-card ol { margin: 8px 0 0; padding-left: 18px; color: var(--text-2); font-size: 13px; line-height: 1.7; }
.plan-card li.done { color: var(--dim); text-decoration: line-through; }
.plan-card li.in_progress { color: var(--accent-text); font-weight: 600; }
.typing { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 2px; }
.typing i { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); animation: typing 1.2s ease-in-out infinite; }
.typing i:nth-child(2) { animation-delay: .15s; }
.typing i:nth-child(3) { animation-delay: .3s; }
@keyframes typing { 0%, 80%, 100% { opacity: .25; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }
@keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

/* ── composer ──────────────────────────────────────────────────────────── */
.composer-wrap { position: relative; padding: 0 max(20px, calc((100% - 820px) / 2)) 12px; background: linear-gradient(0deg, var(--bg) 70%, transparent); }
.to-bottom { position: absolute; left: 50%; top: -50px; z-index: 5; display: grid; place-items: center; width: 38px; height: 38px; transform: translateX(-50%); border: 1px solid var(--line-strong); border-radius: 50%; background: var(--surface); color: var(--text); box-shadow: var(--shadow); }
.to-bottom[hidden] { display: none; }
.to-bottom.has-new::after { content: ""; position: absolute; top: 3px; right: 3px; width: 9px; height: 9px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 2px var(--surface); }
.composer { border: 1px solid var(--line-strong); border-radius: 24px; background: var(--surface); box-shadow: var(--shadow); overflow: hidden; transition: border-color .15s, box-shadow .15s; }
.composer:focus-within { border-color: rgba(var(--accent-rgb), .55); box-shadow: var(--shadow), 0 0 0 4px rgba(var(--accent-rgb), .12); }
.composer textarea { display: block; width: 100%; min-height: 54px; max-height: 240px; resize: none; border: 0; outline: 0; background: transparent; color: var(--text); padding: 16px 18px 6px; font-size: var(--text-size); line-height: 1.55; }
.composer textarea::placeholder { color: var(--dim); }
.composer-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 4px 8px 8px 10px; }
.composer-tools { display: flex; align-items: center; gap: 2px; margin-right: auto; min-width: 0; }
#composerHint { margin-left: 8px; color: var(--dim); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.attachments { display: flex; flex-wrap: wrap; gap: 10px; padding: 14px 16px 0; }
.attachments:empty { display: none; }
.attachment { position: relative; animation: rise .18s ease both; }
.attachment img { display: block; width: 64px; height: 64px; object-fit: cover; border: 1px solid var(--line-strong); border-radius: 12px; }
/* A document has no thumbnail, so the chip carries the only thing that tells
   two of them apart: the name. It is truncated, never wrapped, so a long file
   name cannot push the composer around. */
.attachment-doc { display: flex; align-items: center; gap: 9px; max-width: 220px; height: 64px; padding: 0 14px 0 10px; border: 1px solid var(--line-strong); border-radius: 12px; background: var(--surface-2); }
.attachment-doc-icon { flex: none; padding: 3px 6px; border-radius: 6px; background: rgba(var(--accent-rgb), .15); color: var(--accent-text); font-size: 10px; font-weight: 700; letter-spacing: .04em; }
.attachment-doc-name { min-width: 0; color: var(--text); font-size: 12.5px; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.attachment button { position: absolute; right: -7px; top: -7px; display: grid; place-items: center; width: 22px; height: 22px; padding: 0; border: 2px solid var(--surface); border-radius: 50%; background: var(--surface-3); color: var(--text); }
.attachment button .icon { width: 11px; height: 11px; stroke-width: 2.2; }
.recording-bar { display: flex; align-items: center; gap: 12px; padding: 12px 14px 0 18px; }
.recording-bar[hidden] { display: none; }
.rec-dot { width: 10px; height: 10px; flex: none; border-radius: 50%; background: var(--danger); box-shadow: 0 0 0 4px rgba(var(--danger-rgb), .18); animation: mic-pulse 1.2s ease-in-out infinite; }
.mic-level { flex: 1; min-width: 0; height: 30px; }
.mic-button svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
/* Recording has to be visible at a glance and from across the room: the control
   takes the danger colour and pulses, and the label next to it counts the
   seconds. A microphone that is listening while looking idle is the one bug
   this feature must not have. */
.mic-button.recording { color: var(--danger); background: rgba(var(--danger-rgb), .12); }
.mic-button.recording svg { animation: mic-pulse 1.6s ease-in-out infinite; }
.mic-button.unavailable { color: var(--warning); }
@keyframes mic-pulse { 50% { opacity: .4; } }
.mic-state { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; min-width: 40px; }
.mic-state.recording { color: var(--danger); font-weight: 600; }
.send-button { display: grid; place-items: center; width: 38px; height: 38px; padding: 0; flex: none; border: 0; border-radius: 50%; background: var(--gradient); color: #fff; box-shadow: 0 6px 18px rgba(var(--accent-rgb), .35); transition: transform .12s, box-shadow .12s; }
.send-button svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.send-button:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 8px 22px rgba(var(--accent-rgb), .45); }
.send-button:disabled { opacity: 1; background: var(--surface-3); color: var(--dim); box-shadow: none; }
.stop-button { display: inline-flex; align-items: center; gap: 8px; height: 38px; padding: 0 16px 0 13px; border: 1px solid var(--line-strong); border-radius: 999px; background: var(--surface-2); color: var(--text); font-size: 13px; font-weight: 650; }
.stop-button[hidden] { display: none; }
.stop-button:hover:not(:disabled) { background: var(--surface-3); }
.stop-square { width: 10px; height: 10px; border-radius: 2.5px; background: currentColor; }
.disclaimer { margin: 8px 0 0; text-align: center; color: var(--dim); font-size: 11px; }

/* ── dialogs, toasts ───────────────────────────────────────────────────── */
dialog { width: min(640px, calc(100vw - 32px)); max-height: min(740px, calc(100vh - 32px)); max-height: min(740px, calc(100dvh - 32px)); padding: 0; color: var(--text); border: 1px solid var(--line-strong); border-radius: 20px; background: var(--surface); box-shadow: 0 30px 100px rgba(0, 0, 0, .5); }
dialog[open] { display: flex; flex-direction: column; animation: rise .2s ease both; }
dialog::backdrop { background: rgba(5, 6, 10, .6); backdrop-filter: blur(6px); }
.dialog-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 16px 12px 22px; border-bottom: 1px solid var(--line); }
.dialog-head h2 { margin: 4px 0 0; font-size: 17px; letter-spacing: -.01em; }
.dialog-body { padding: 4px 22px 18px; overflow-y: auto; }
dialog pre { margin: 0; padding: 18px 22px; max-height: 480px; overflow: auto; white-space: pre-wrap; color: var(--text-2); font: 11.5px/1.6 var(--mono); }
.dialog-actions { padding: 12px 22px 18px; text-align: right; border-top: 1px solid var(--line); }
.mirror-meta { margin: 0; padding: 12px 22px 0; color: var(--dim); font-size: 12px; overflow-wrap: anywhere; }
.mirror-log { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 22px; display: flex; flex-direction: column; gap: 10px; }
.mirror-msg { max-width: 84%; padding: 9px 13px; border-radius: 14px; background: var(--surface-2); min-width: 0; }
.mirror-msg.user { align-self: flex-end; background: rgba(var(--accent-rgb), .12); }
.mirror-msg .mirror-who { display: block; margin-bottom: 4px; color: var(--dim); font-size: 10.5px; font-weight: 650; text-transform: uppercase; letter-spacing: .04em; }
.mirror-log .thought { align-self: flex-start; width: 100%; max-width: 84%; }
.mirror-note { align-self: center; margin: 0; color: var(--dim); font-size: 11.5px; text-align: center; }
.mirror-tool { align-self: stretch; min-width: 0; border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; color: var(--text-2); font: 11.5px/1.55 var(--mono); }
.mirror-tool.error { border-color: rgba(214, 96, 84, .5); }
.mirror-tool .mirror-tool-name { font-weight: 700; color: var(--text); }
.mirror-tool pre { margin: 5px 0 0; padding: 0; max-height: 170px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dim); font: inherit; }
.mirror-send { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 10px 22px 2px; border-top: 1px solid var(--line); }
.mirror-send[hidden] { display: none; }
.mirror-input { width: 100%; min-height: 46px; padding: 9px 12px; border: 1px solid var(--line-strong); border-radius: 12px; background: var(--surface-2); color: var(--text); font: 13px/1.5 inherit; resize: vertical; }
.mirror-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.mirror-send-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mirror-send-state { margin: 0; color: var(--dim); font-size: 11.5px; overflow-wrap: anywhere; }
.mirror-send-state.ok { color: var(--success); }
.mirror-send-state.error { color: var(--danger); }
.mirror-pending { color: var(--warning); font-weight: 650; }
.mirror-hint { margin: 0; padding: 10px 22px 16px; border-top: 1px solid var(--line); color: var(--dim); font-size: 11.5px; }
.mirror-send + .mirror-hint { border-top: 0; padding-top: 6px; }
.settings-group { padding: 16px 0; border-bottom: 1px solid var(--line); }
.settings-group:last-child { border-bottom: 0; }
.settings-group h3 { margin: 0 0 12px; font-size: 11px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); }
.field-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin: 0 0 12px; flex-wrap: wrap; }
.field-label { font-size: 13.5px; font-weight: 600; }
.hint { margin: -4px 0 12px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.hint.mono { font-family: var(--mono); font-size: 11.5px; margin-top: 8px; }
.hint[hidden] { display: none; }
.control { min-width: 200px; max-width: 100%; padding: 8px 12px; border: 1px solid var(--line-strong); border-radius: 10px; background: var(--surface-2); font-size: 13px; outline: none; }
.control:focus { border-color: rgba(var(--accent-rgb), .6); }
.segmented { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface-2); }
.segmented button { border: 0; border-radius: 9px; background: transparent; color: var(--muted); padding: 6px 12px; font-size: 12.5px; font-weight: 600; }
.segmented button[aria-pressed="true"] { background: var(--surface); color: var(--text); box-shadow: 0 1px 4px rgba(0, 0, 0, .22); }
.range-wrap { display: inline-flex; align-items: center; gap: 10px; }
.range-wrap input { accent-color: var(--accent); width: 160px; }
.range-wrap output { min-width: 48px; font-variant-numeric: tabular-nums; color: var(--text-2); font-size: 12.5px; }
.switch-row { display: flex; align-items: flex-start; gap: 12px; margin-top: 4px; cursor: pointer; }
.switch-row input { position: absolute; opacity: 0; pointer-events: none; }
.switch { position: relative; width: 38px; height: 22px; flex: none; border-radius: 999px; background: var(--surface-3); transition: background .15s; margin-top: 1px; }
.switch::after { content: ""; position: absolute; left: 3px; top: 3px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform .15s; box-shadow: 0 1px 3px rgba(0, 0, 0, .3); }
.switch-row input:checked + .switch { background: var(--accent); }
.switch-row input:checked + .switch::after { transform: translateX(16px); }
.switch-row input:focus-visible + .switch { outline: 2px solid rgba(var(--accent-rgb), .8); outline-offset: 2px; }
.switch-row strong { display: block; font-size: 13.5px; }
.switch-row small { display: block; margin-top: 2px; color: var(--muted); font-size: 12px; line-height: 1.45; }
.policy-list { display: flex; flex-wrap: wrap; gap: 6px; }
.button-row { display: inline-flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.device-list { display: grid; gap: 6px; }
.device-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; font-size: 12.5px; }
.device-row small { display: block; color: var(--muted); font-size: 11.5px; }
.device-row button { flex: none; }
.lightbox { width: auto; max-width: 96vw; max-height: 94vh; padding: 0; border: 0; background: transparent; box-shadow: none; overflow: visible; }
.lightbox img { display: block; max-width: 96vw; max-height: 94vh; border-radius: 14px; box-shadow: 0 30px 100px rgba(0, 0, 0, .6); }
.toast-stack { position: fixed; left: 50%; top: calc(70px + env(safe-area-inset-top)); z-index: 70; display: flex; flex-direction: column; align-items: center; gap: 8px; transform: translateX(-50%); pointer-events: none; width: max-content; max-width: calc(100vw - 32px); }
.toast { pointer-events: auto; max-width: min(560px, calc(100vw - 32px)); padding: 11px 16px; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--surface-3); box-shadow: var(--shadow); color: var(--text); font-size: 13px; line-height: 1.45; animation: rise .2s ease both; }
.toast.error { border-color: rgba(var(--danger-rgb), .5); }
.toast.leaving { opacity: 0; transform: translateY(-6px); transition: opacity .2s, transform .2s; }

@media (max-width: 1080px) {
  .status-pills .chip:not(.good):not(.warn) { display: none; }
}

@media (max-width: 760px) {
  .app-shell { grid-template-columns: 1fr; }
  .sidebar { position: fixed; inset: 0 auto 0 0; z-index: 50; width: min(304px, 86vw); box-shadow: 18px 0 60px rgba(0, 0, 0, .45); transform: none; opacity: 1; padding: calc(14px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom)) calc(12px + env(safe-area-inset-left)); }
  body.sidebar-collapsed .app-shell { grid-template-columns: 1fr; }
  body.sidebar-collapsed .sidebar { transform: translateX(-105%); }
  body:not(.sidebar-collapsed) .sidebar-backdrop { display: block; position: fixed; inset: 0; z-index: 45; background: rgba(5, 6, 10, .5); backdrop-filter: blur(2px); }
  /* This control lives outside the sliding grid. Mobile Safari can clip or
     lose the topbar control after the fixed sidebar is transformed away, so
     reopening must not depend on anything inside that layout. */
  body.sidebar-collapsed .sidebar-reopen {
    position: fixed;
    z-index: 40;
    top: calc(11px + env(safe-area-inset-top));
    left: calc(10px + env(safe-area-inset-left));
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: 11px;
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 5px 20px rgba(0, 0, 0, .3);
  }
  body.sidebar-collapsed .sidebar-toggle { visibility: hidden; }
  .topbar { min-height: 60px; padding: calc(10px + env(safe-area-inset-top)) calc(10px + env(safe-area-inset-right)) 10px calc(10px + env(safe-area-inset-left)); }
  .status-pills .chip:not(.warn) { display: none; }
  .context-meter span { display: none; }
  .model-select-wrap select { max-width: 52vw; font-size: 15.5px; }
  .conversation { padding: 22px calc(14px + env(safe-area-inset-right)) 28px calc(14px + env(safe-area-inset-left)); }
  .composer-wrap { padding: 0 calc(10px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) calc(10px + env(safe-area-inset-left)); }
  .suggestions { grid-template-columns: 1fr; }
  #composerHint, .disclaimer { display: none; }
  .turn { grid-template-columns: 26px minmax(0, 1fr); gap: 10px; }
  .turn.user { grid-template-columns: minmax(0, 1fr); }
  .avatar { width: 26px; height: 26px; border-radius: 9px; }
  .user-body { max-width: 90%; }
  .conversation > .event-note { margin-left: 36px; }
  .image-gallery img { width: 132px; height: 100px; }
  .new-chat-button kbd { display: none; }
}

@media (pointer: coarse) {
  /* Safari zooms the page when a field with text under 16px takes focus, and
     never zooms back: the layout stays magnified and the composer slides out
     of view. 16px is the threshold, not an aesthetic preference. */
  .composer textarea { font-size: 16px; }
  .search-field input, .control { font-size: 16px; }

  /* Finger targets. 28px gets mis-hit, and the mistake here is sending or
     attaching something the user did not mean to. */
  .icon-button { width: 42px; height: 42px; }
  /* A finger has no hover, so a control that appears on hover is a control that
     never appears: the answer's actions — copy, and the voice, the one thing
     worth stopping — are always visible here. */
  .message-actions { opacity: 1; }
  .action-button { width: 36px; height: 36px; }
  .send-button { width: 42px; height: 42px; }
  .stop-button { height: 42px; }
  .sidebar-toggle, .sidebar-close, .sidebar-reopen { min-width: 40px; min-height: 40px; }
  .attachment button { width: 26px; height: 26px; right: -9px; top: -9px; }
  .history-item { padding: 11px 8px 11px 10px; }

  /* A conversation's delete control appeared only on :hover, which a finger
     does not have: from a phone NOTHING could be deleted. */
  .history-delete { opacity: 1; color: var(--dim); padding: 6px 8px; }
  .code-copy span { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; transition: none !important; animation-duration: .01ms !important; animation-iteration-count: 1 !important; }
  /* The pulse goes, the colour and the counter stay: the recording state is
     information, not decoration, so it must survive this preference. */
  .mic-button.recording svg { animation: none; }
  /* Likewise for the voice: the accent colour and the stop glyph still say
     which message is speaking, and only the movement is dropped. */
  .speak-button.speaking { animation: none; }
}
`;
