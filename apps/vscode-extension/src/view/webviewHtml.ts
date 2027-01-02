/**
 * Webview markup. Strict CSP, theme-aware via VS Code CSS variables. The
 * renderer script is NOT inlined here: it lives in src/webview/main.ts,
 * bundled by esbuild to dist/webview.js and referenced with a nonce'd
 * <script src> (the v0.5.2 template-escaping incident is why no JavaScript
 * may ever live inside this template string again).
 *
 * Layout: pill badges for per-generation
 * metrics (context / output / time / speed), the model shown in the top
 * bar and in the composer, a collapsible "Thought" section fed by the
 * reasoning channel, and the plan dropdown the top bar's Plan button opens.
 */

/**
 * Produce the complete webview document as a pure string. Dynamic host values
 * are escaped before interpolation and the nonce is the only script authority;
 * no workspace operation is exposed to browser code, which communicates only
 * typed user intent and review decisions back to the extension host.
 * `scriptUri` must be a webview URI (asWebviewUri) for dist/webview.js.
 */
export function webviewHtml(
  nonce: string,
  workspaceRoot: string,
  writesPolicy: string,
  scriptUri: string,
  /** Shown on the starting page: no configuration file, built-in defaults. */
  configNotice?: string,
): string {
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px);
         color: var(--vscode-foreground); margin: 0; display: flex;
         flex-direction: column; height: 100vh; }
  @keyframes lh-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

  .pill { display: inline-flex; align-items: center; gap: 4px;
          padding: 2px 9px; border-radius: 10px; font-size: 0.78em;
          border: 1px solid var(--vscode-panel-border);
          background: var(--vscode-editorWidget-background);
          white-space: nowrap; }
  .pill.err { border-color: var(--vscode-errorForeground);
              color: var(--vscode-errorForeground); }

  #topbar { position: relative; display: flex; flex-wrap: nowrap; gap: 4px; align-items: center;
            padding: 6px 8px 6px 12px; border-bottom: 1px solid var(--vscode-panel-border); }
  #topbar .plain { font-size: 0.78em; opacity: 0.7; }
  #topbar .spacer { flex: 1; }
  /* Status: one quiet line, a coloured dot, the model, then the details. */
  #statusArea { display: flex; flex-wrap: nowrap; gap: 0; align-items: center;
                min-width: 0; overflow: hidden; font-size: 0.85em; }
  #statusArea::before { content: ""; flex: none; width: 7px; height: 7px; margin-right: 8px;
                        border-radius: 50%; background: var(--vscode-descriptionForeground); }
  #statusArea[data-state="ok"]::before { background: var(--vscode-testing-iconPassed, #73c991); }
  #statusArea[data-state="err"]::before { background: var(--vscode-notificationsWarningIcon-foreground, #cca700);
                                          animation: lh-pulse 1.6s ease-in-out infinite; }
  #statusArea .pill { border: none; background: none; padding: 0; border-radius: 0;
                      font-size: 1em; color: var(--vscode-descriptionForeground);
                      overflow: hidden; text-overflow: ellipsis; }
  #statusArea .pill:not(:last-child)::after { content: "·"; margin: 0 7px; opacity: 0.6; }
  #statusArea .pill.model { color: var(--vscode-foreground); font-weight: 600; }
  #statusArea .pill.err { color: var(--vscode-notificationsWarningIcon-foreground, #cca700); }
  /* A phone has room for the model identity, not a second line of metadata.
     The profile selector remains available in the composer below. */
  @media (max-width: 480px) {
    #topbar .spacer { display: none; }
    #statusArea { flex: 1; }
    #statusArea .pill.model {
      display: block; min-width: 0; max-width: 100%;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    #statusArea .pill.model::after { content: none; }
    #statusArea .pill.profile, #statusArea .pill.context { display: none; }
  }
  .topbtn { border: none; border-radius: 5px; background: transparent;
            color: var(--vscode-descriptionForeground); cursor: pointer;
            padding: 2px 7px; font-size: 0.9em; line-height: 1.5; white-space: nowrap; }
  .topbtn:hover { color: var(--vscode-foreground); }
  .topbtn:hover { background: var(--vscode-list-hoverBackground); }
  .topbtn:disabled { opacity: 0.5; cursor: default; }

  /* The log lives in a positioned column so the jump button can float over
     its bottom-right corner; hiding the column also hides the button. */
  #logWrap { position: relative; flex: 1; min-height: 0; display: flex; }
  #logWrap[hidden] { display: none; }
  #log { flex: 1; overflow-y: auto; padding: 8px 14px 14px; }
  #toBottom { position: absolute; right: 16px; bottom: 12px;
              width: 26px; height: 26px; padding: 0; font-size: 0.9em;
              display: flex; align-items: center; justify-content: center;
              border: 1px solid var(--vscode-panel-border); border-radius: 50%;
              background: var(--vscode-editorWidget-background);
              color: var(--vscode-foreground); cursor: pointer; opacity: 0.85; }
  #toBottom:hover { opacity: 1; background: var(--vscode-list-hoverBackground); }
  #toBottom[hidden] { display: none; }

  /* The plan is the state of the work, not a message: it is revised while the
     turn runs and stays true long after the event that created it has scrolled
     away. So it lives in a dropdown anchored under its own top-bar button,
     floating over the log — opening it never moves the text being read. */
  #planPanel { position: absolute; top: calc(100% - 2px); right: 8px; z-index: 10;
               width: min(420px, calc(100vw - 24px)); max-height: min(46vh, 380px);
               overflow-y: auto; padding: 9px 10px; border-radius: 8px;
               border: 1px solid var(--vscode-panel-border);
               background: var(--vscode-editorWidget-background);
               box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28); }
  #planPanel[hidden] { display: none; }
  .planhead { font-size: 0.78em; font-weight: 600; margin-bottom: 6px; }
  .planwhy { font-size: 0.78em; color: var(--vscode-descriptionForeground);
             margin: 0 0 6px; overflow-wrap: anywhere; }
  #planPanel progress { display: block; width: 100%; height: 5px; margin-bottom: 7px;
                   accent-color: var(--vscode-progressBar-background); }
  .planitems { margin: 0; padding: 0; list-style: none; display: grid; gap: 3px; }
  .planitem { font-size: 0.78em; opacity: 0.72; }
  .planitem.in_progress { opacity: 1; color: var(--vscode-progressBar-background); }
  .planitem.done { opacity: 0.58; text-decoration: line-through; }
  /* A plan that moved while its dropdown was closed: the button says so, and
     stops the moment the reader opens it. */
  #planBtn.attention { color: var(--vscode-progressBar-background); }
  #planBtn.attention::after { content: " ●"; animation: lh-pulse 1.6s ease-in-out infinite; }

  #remoteBanner { padding: 4px 12px; font-size: 0.8em; border-bottom: 1px solid var(--vscode-panel-border);
                  background: var(--vscode-editorWidget-background); color: var(--vscode-descriptionForeground); }
  #remoteBanner[data-state="reconnecting"], #remoteBanner[data-state="closed"] {
                  color: var(--vscode-errorForeground); }
  #artifacts { border-bottom: 1px solid var(--vscode-panel-border); font-size: 0.85em; }
  #artifacts[hidden] { display: none; }
  #artifacts summary { cursor: pointer; padding: 4px 12px; color: var(--vscode-descriptionForeground); }
  #artifactList { max-height: 30vh; overflow-y: auto; padding: 0 6px 6px; }
  .artifact-row { display: flex; align-items: center; gap: 2px; border-radius: 6px; }
  .artifact-row:hover { background: var(--vscode-list-hoverBackground); }
  .artifact-open { flex: 1; min-width: 0; display: flex; gap: 8px; align-items: baseline; text-align: left;
                   border: none; background: transparent; color: inherit; cursor: pointer; padding: 4px 6px; }
  .artifact-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .artifact-meta { flex: none; font-size: 0.85em; color: var(--vscode-descriptionForeground); }
  .artifact-action { border: none; background: transparent; color: var(--vscode-descriptionForeground);
                     cursor: pointer; padding: 2px 6px; border-radius: 4px; }
  .artifact-action:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, transparent); }
  #chatPanel { flex: 1; overflow-y: auto; padding: 6px; }
  .chatrow { display: flex; align-items: center; gap: 6px; padding: 7px 9px;
             border-radius: 6px; cursor: pointer; }
  .chatrow:hover { background: var(--vscode-list-hoverBackground); }
  .chatrow.current { background: var(--vscode-list-activeSelectionBackground);
                     color: var(--vscode-list-activeSelectionForeground); }
  .chatrow.running { border-left: 2px solid var(--vscode-progressBar-background); }
  .chatrow.attention { border-left: 2px solid var(--vscode-notificationsWarningIcon-foreground); }
  .chatrow .titles { flex: 1; min-width: 0; }
  .chatrow .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chatrow .when { font-size: 0.75em; opacity: 0.6; }
  .chatrow .del { border: none; background: transparent; cursor: pointer;
                  color: inherit; opacity: 0.6; padding: 2px 6px; border-radius: 4px; }
  .chatrow .del:hover { opacity: 1; background: var(--vscode-list-hoverBackground); }
  .chatempty { padding: 10px; opacity: 0.7; font-size: 0.9em; }

  /* The starting page: what this tool is, and the two ways forward — a chat
     that already exists, or the first message of a new one. It is not a chat
     of its own: an empty chat is never written, so leaving the editor here
     costs nothing and adds nothing to the list below. */
  #welcome { flex: 1; min-height: 0; overflow-y: auto; padding: 18px 16px 8px; }
  #welcome[hidden] { display: none; }
  #welcome h1 { margin: 0 0 6px; font-size: 1.16em; font-weight: 600; }
  .welcome-lead { margin: 0 0 14px; font-size: 0.92em; line-height: 1.5;
                  color: var(--vscode-descriptionForeground); }
  .welcome-config { margin: 0 0 14px; padding: 6px 10px; font-size: 0.88em; line-height: 1.45;
                    border-left: 3px solid var(--vscode-editorWarning-foreground);
                    background: var(--vscode-textBlockQuote-background); }
  .welcome-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 18px; }
  .welcome-actions button { border: 1px solid var(--vscode-button-border, transparent);
            border-radius: 6px; padding: 5px 11px; cursor: pointer; font-size: 0.9em;
            color: var(--vscode-button-secondaryForeground);
            background: var(--vscode-button-secondaryBackground); }
  .welcome-actions button:hover {
            background: var(--vscode-button-secondaryHoverBackground,
                              var(--vscode-button-secondaryBackground)); }
  .welcome-actions button.primary { color: var(--vscode-button-foreground);
            background: var(--vscode-button-background); }
  .welcome-actions button.primary:hover {
            background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
  .welcome-section { font-size: 0.78em; font-weight: 600; letter-spacing: 0.04em;
                     text-transform: uppercase; color: var(--vscode-descriptionForeground);
                     margin: 0 0 4px; }
  .msg { margin: 10px 0; padding: 8px 12px; border-radius: 10px;
         white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
  .user { background: var(--vscode-input-background);
          border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  .assistant { background: transparent; padding-left: 2px; padding-right: 2px; }
  .msg .gallery { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .msg .gallery img { max-width: 100%; max-height: 320px; border-radius: 6px;
                      border: 1px solid var(--vscode-panel-border); display: block; }

  /* Answers, drawn by the shared renderer (@localharness/markdown) — the same
     one the web page uses — in the editor's own theme. Elements, not
     pre-wrapped text, so the container goes back to normal white space. */
  .markdown { white-space: normal; line-height: 1.55; overflow-wrap: anywhere; }
  .markdown > :first-child { margin-top: 0; }
  .markdown > :last-child { margin-bottom: 0; }
  .markdown p { margin: 0 0 0.7em; }
  .markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 {
    margin: 1em 0 0.4em; line-height: 1.3; font-weight: 600; }
  .markdown h1 { font-size: 1.3em; }
  .markdown h2 { font-size: 1.18em; }
  .markdown h3 { font-size: 1.08em; }
  .markdown h4, .markdown h5, .markdown h6 { font-size: 1em; }
  .markdown ul, .markdown ol { margin: 0 0 0.7em; padding-left: 1.4em; }
  .markdown li { margin: 0.15em 0; }
  .markdown ul.task-list { list-style: none; padding-left: 0.2em; }
  .markdown li.task { display: flex; align-items: baseline; gap: 0.5em; }
  .task-box { width: 11px; height: 11px; flex: none; border-radius: 3px;
              border: 1px solid var(--vscode-checkbox-border, var(--vscode-panel-border)); }
  .task-box.checked { background: var(--vscode-button-background);
                      border-color: var(--vscode-button-background); }
  .markdown blockquote { margin: 0 0 0.7em; padding: 0.3em 0.8em;
          border-left: 3px solid var(--vscode-textBlockQuote-border, var(--vscode-panel-border));
          background: var(--vscode-textBlockQuote-background, transparent); }
  .markdown hr { border: 0; border-top: 1px solid var(--vscode-panel-border); margin: 1em 0; }
  .markdown a { color: var(--vscode-textLink-foreground); }
  .markdown a:hover { color: var(--vscode-textLink-activeForeground); }
  .markdown del { opacity: 0.7; }
  .table-wrap { margin: 0 0 0.8em; overflow-x: auto; border-radius: 6px;
                border: 1px solid var(--vscode-panel-border); }
  .markdown table { border-collapse: collapse; width: 100%; font-size: 0.92em; }
  .markdown th, .markdown td { padding: 4px 8px; text-align: left; vertical-align: top;
                               border-bottom: 1px solid var(--vscode-panel-border); }
  .markdown th { font-weight: 600; background: var(--vscode-editorWidget-background, transparent); }
  .markdown tbody tr:last-child td { border-bottom: 0; }
  .markdown .align-center { text-align: center; }
  .markdown .align-right { text-align: right; }
  .inline-code, .math-inline { font-family: var(--vscode-editor-font-family); font-size: 0.9em;
                background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.15));
                padding: 0 4px; border-radius: 4px; }
  .math-block { margin: 0 0 0.8em; padding: 6px 10px; overflow-x: auto; text-align: center;
                border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .math-block code { font-family: var(--vscode-editor-font-family); white-space: pre; }
  .code-block { margin: 8px 0; border: 1px solid var(--vscode-panel-border);
                border-radius: 8px; overflow: hidden;
                background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.12)); }
  .code-head { display: flex; align-items: center; justify-content: space-between;
               gap: 6px; padding: 3px 4px 3px 10px; font-size: 0.75em;
               border-bottom: 1px solid var(--vscode-panel-border); }
  .code-lang { opacity: 0.65; letter-spacing: 0.03em; }
  .code-copy { display: inline-flex; align-items: center; gap: 4px; border: none;
               background: transparent; cursor: pointer; color: var(--vscode-foreground);
               opacity: 0.7; font-size: 1em; padding: 2px 7px; border-radius: 4px;
               white-space: nowrap; }
  .code-copy:hover { opacity: 1; background: var(--vscode-list-hoverBackground); }
  .code-copy.done { opacity: 1; color: var(--vscode-testing-iconPassed, #2ea043); }
  .code-copy .icon { width: 12px; height: 12px; fill: none; stroke: currentColor;
                     stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
  .code-block pre { margin: 0; padding: 8px 10px; overflow-x: auto;
                    font-family: var(--vscode-editor-font-family);
                    font-size: 0.9em; white-space: pre; }
  .code-block pre code { font-family: inherit; }
  .code-block.streaming pre { border-bottom: 2px solid var(--vscode-progressBar-background); }
  /* Token colours come from colours every theme defines, so code follows the
     editor's theme instead of carrying a palette of its own. */
  .tok-comment { color: var(--vscode-descriptionForeground); font-style: italic; }
  .tok-string { color: var(--vscode-debugTokenExpression-string, #ce9178); }
  .tok-number { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
  .tok-keyword { color: var(--vscode-symbolIcon-keywordForeground, #c586c0); }
  .tok-type { color: var(--vscode-symbolIcon-classForeground, #4ec9b0); }
  .tok-builtin { color: var(--vscode-symbolIcon-constantForeground, #4fc1ff); }
  .tok-function { color: var(--vscode-symbolIcon-functionForeground, #dcdcaa); }
  .tok-property, .tok-attr { color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe); }
  .tok-variable { color: var(--vscode-symbolIcon-variableForeground, #9cdcfe); }
  .tok-operator { color: var(--vscode-symbolIcon-operatorForeground, #d4d4d4); }
  .tok-tag { color: var(--vscode-debugTokenExpression-name, #569cd6); }
  .tok-meta { color: var(--vscode-symbolIcon-namespaceForeground, #d7ba7d); }
  .tok-inserted { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
  .tok-deleted { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }

  /* Generation metrics: one muted line under the step, not a row of badges. */
  .pills { display: flex; flex-wrap: wrap; align-items: center; row-gap: 2px;
           margin: 2px 0 10px 2px; font-size: 0.78em;
           color: var(--vscode-descriptionForeground); }
  .pills .pill { border: none; background: none; padding: 0; border-radius: 0;
                 font-size: 1em; }
  .pills .pill:not(:last-child)::after { content: "·"; margin: 0 6px; opacity: 0.6; }
  .pills .pill.strong { color: var(--vscode-foreground); }
  .pills.live { position: sticky; bottom: 0; padding: 4px 2px;
                background: var(--vscode-sideBar-background); }
  .pill.active { color: var(--vscode-textLink-foreground); font-weight: 600; }
  .pill.active { animation: lh-pulse 1.4s ease-in-out infinite; }
  .pills .pill.err { color: var(--vscode-errorForeground); }

  details.thought { margin: 4px 0; }
  details.thought summary { cursor: pointer; font-size: 0.82em; font-style: italic;
          color: var(--vscode-descriptionForeground);
          display: inline-flex; align-items: center; gap: 4px;
          padding: 1px 0; list-style: none; }
  details.thought summary::before { content: "∴"; font-style: normal; }
  details.thought summary:hover { color: var(--vscode-foreground); }
  details.thought summary::-webkit-details-marker { display: none; }
  details.thought summary::after { content: "▾"; opacity: 0.7; }
  details.thought[open] summary::after { content: "▴"; }
  /* The thought is dimmed with a colour, not with opacity: opacity would
     fade the whole subtree and no rule could bring a code box back to a
     readable contrast. */
  details.thought .body { margin: 6px 0 0 4px; padding-left: 8px;
          border-left: 2px solid var(--vscode-panel-border);
          font-size: 0.85em; color: var(--vscode-descriptionForeground);
          word-break: break-word; }
  details.thought .body .code-block,
  details.thought .body .inline-code { color: var(--vscode-foreground); }

  /* Tool steps stay one line while closed. The dot is decorative; the
     optional status word is real text and is therefore available to screen
     readers as well as to people who do not distinguish colours. */
  .chip { position: relative; margin: 6px 0 2px; padding: 1px 0 1px 18px;
          font-family: var(--vscode-editor-font-family); font-size: 0.86em;
          white-space: pre-wrap; word-break: break-word; }
  .chip::before { content: "●"; position: absolute; left: 2px; top: 0.2em;
                  font-size: 0.85em; color: var(--vscode-descriptionForeground);
                  animation: lh-pulse 1.2s ease-in-out infinite; }
  .chip.ok::before { color: var(--vscode-testing-iconPassed, #2ea043); animation: none; }
  .chip.err::before, .chip.failed::before, .chip.denied::before {
    color: var(--vscode-errorForeground); animation: none; }
  .chip.reviewing::before { color: var(--vscode-focusBorder); }
  .chip.denied::before { color: var(--vscode-errorForeground); animation: none; }
  .chip.undone::before, .chip.cancelled::before {
    color: var(--vscode-descriptionForeground); animation: none; }
  .chip-label { color: var(--vscode-foreground); font-size: 1.08em;
                overflow-wrap: anywhere; }
  .chip-status { margin-left: 6px; color: var(--vscode-descriptionForeground);
                 font-size: 0.92em; }
  .chip.failed .chip-status, .chip.denied .chip-status { color: var(--vscode-errorForeground); }
  .chip.cancelled .chip-status, .chip.undone .chip-status { color: var(--vscode-descriptionForeground); }

  .audit { margin-top: 7px; padding: 7px 8px; border-radius: 6px;
           border: 1px solid var(--vscode-panel-border);
           background: var(--vscode-editorWidget-background);
           font-family: var(--vscode-font-family); }
  .audit-title { display: flex; align-items: center; justify-content: space-between;
                 gap: 8px; margin-bottom: 4px; font-size: 0.88em;
                 font-weight: 600; }
  .audit-row { display: grid; grid-template-columns: minmax(76px, 0.34fr) 1fr;
               gap: 7px; padding: 2px 0; font-size: 0.82em; line-height: 1.35; }
  .audit-key { color: var(--vscode-descriptionForeground); }
  .audit-value { overflow-wrap: anywhere; }
  .audit-link { border: 0; padding: 0; background: transparent; cursor: pointer;
                color: var(--vscode-textLink-foreground); font: inherit;
                font-size: 0.9em; white-space: nowrap; }
  .audit-link:hover { color: var(--vscode-textLink-activeForeground); }

  /* Tool details stay compact until the reader opens their native disclosure. */
  .command-details { margin-top: 2px; }
  .command-details > summary { cursor: pointer; display: block; position: relative;
                                padding: 0 18px 0 0; list-style: none; min-height: 18px;
                                color: var(--vscode-descriptionForeground); font-size: 0.92em; }
  .command-details > summary::-webkit-details-marker { display: none; }
  .command-details > summary::after { content: "▾"; position: absolute; right: 2px; top: 0;
                                      opacity: 0.7; font-family: var(--vscode-font-family); }
  .command-details > summary:focus-visible { outline: 1px solid var(--vscode-focusBorder);
                                              outline-offset: 2px; }
  .command-details > .io { display: none; }
  .command-details[open] > .io { display: block; max-height: 180px;
                                  overflow: auto; margin: 4px 0 0 12px; }
  .io-text { white-space: pre-wrap; word-break: break-word; margin: 0; }
  .io-text.out { margin-top: 6px; opacity: 0.85; }
  .io-text.empty { opacity: 0.5; font-style: italic; }
  .io-text.unasked { color: var(--vscode-notificationsWarningIcon-foreground, #cca700); }
  .io-text.error { color: var(--vscode-errorForeground); }
  .io-text.diagnostics { color: var(--vscode-descriptionForeground); }
  .io-progress { margin: 4px 0; color: var(--vscode-descriptionForeground);
                 white-space: pre-wrap; overflow-wrap: anywhere; }
  .io-more { display: block; margin-top: 2px;
             padding: 0; border: 0; background: none; cursor: pointer;
             font: inherit; font-size: 0.85em; text-decoration: underline;
             color: var(--vscode-textLink-foreground); }
  .review { margin-top: 8px; padding-top: 7px;
            border-top: 1px solid var(--vscode-panel-border);
            font-family: var(--vscode-font-family); }
  .review-title { font-weight: 600; margin-bottom: 3px; }
  .review-meta { opacity: 0.7; font-size: 0.88em; }
  .review-file { display: flex; align-items: center; justify-content: space-between;
                 gap: 6px; margin: 3px 0; }
  .review-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .review-actions button { border: 1px solid var(--vscode-button-border, transparent);
            border-radius: 5px; padding: 4px 9px; cursor: pointer;
            color: var(--vscode-button-secondaryForeground);
            background: var(--vscode-button-secondaryBackground); }
  .review-actions button.primary { color: var(--vscode-button-foreground);
            background: var(--vscode-button-background); }
  .review-actions button:disabled { opacity: 0.5; cursor: default; }
  .banner { margin: 8px 0; padding: 6px 10px; font-size: 0.9em;
            border: 1px solid var(--vscode-errorForeground); border-radius: 6px; }
  .note { margin: 4px 0; font-size: 0.8em; opacity: 0.7; }
  .ai-notice { margin: 6px 0 0; text-align: center; font-size: 0.7em;
               color: var(--vscode-descriptionForeground); opacity: 0.8; }

  #composerWrap { display: flex; flex-direction: column-reverse; padding: 6px 10px 8px; }
  #composer { border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
              border-radius: 12px; background: var(--vscode-input-background);
              box-shadow: 0 1px 6px rgba(0, 0, 0, 0.25); }
  #composer:focus-within { border-color: var(--vscode-focusBorder); }
  #dropHint { position: fixed; inset: 8px; z-index: 100; display: grid;
              place-items: center; pointer-events: none; border: 2px dashed var(--vscode-focusBorder);
              border-radius: 10px; color: var(--vscode-foreground);
              background: color-mix(in srgb, var(--vscode-sideBar-background) 88%, transparent);
              font-weight: 600; text-align: center; }
  #dropHint[hidden] { display: none; }
  #input { width: 100%; box-sizing: border-box; resize: none; border: none;
           outline: none; padding: 10px 12px 4px; background: transparent; line-height: 1.45;
           font-size: inherit;
           color: var(--vscode-input-foreground); font-family: inherit; }
  #thumbs { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 8px 0; }
  .thumb { position: relative; width: 52px; height: 52px; border-radius: 6px;
           overflow: hidden; border: 1px solid var(--vscode-panel-border); }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .thumb-rm { position: absolute; top: 1px; right: 1px; width: 16px; height: 16px;
              padding: 0; line-height: 14px; border: none; border-radius: 50%;
              cursor: pointer; font-size: 12px;
              background: var(--vscode-badge-background);
              color: var(--vscode-badge-foreground); }
  #composerBar { display: flex; align-items: center; gap: 2px;
                 padding: 2px 6px 6px 8px; }
  #composerBar .info { font-size: 0.75em; opacity: 0.6; overflow: hidden;
                       text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  /* In a narrow side bar the top bar already names the model: give the
     controls the room. */
  @media (max-width: 560px) { #composerBar .info { visibility: hidden; } }
  /* The "+" menu on the left of the composer: every way to add something to
     the message (workspace files, mentions, images, a screenshot) behind one
     button, as in Claude. Menu colours follow the VS Code theme. */
  .plus-wrap { position: relative; flex: none; margin-right: 4px; }
  #plusBtn { width: 26px; height: 26px; padding: 0; border-radius: 50%; cursor: pointer;
             border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
             background: transparent; color: var(--vscode-foreground);
             font-size: 1.15em; line-height: 22px; opacity: 0.85; }
  #plusBtn:hover, #plusBtn[aria-expanded="true"] { opacity: 1; background: var(--vscode-list-hoverBackground); }
  #plusBtn:focus-visible, .menu-item:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  #plusBtn:disabled { opacity: 0.4; cursor: default; background: transparent; }
  #composerMenu { position: absolute; bottom: calc(100% + 6px); left: 0; z-index: 60;
                  min-width: 240px; max-width: min(320px, calc(100vw - 32px)); padding: 4px;
                  border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border, var(--vscode-panel-border)));
                  border-radius: 8px;
                  background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
                  color: var(--vscode-menu-foreground, var(--vscode-foreground));
                  box-shadow: 0 2px 10px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.35)); }
  #composerMenu[hidden] { display: none; }
  /* The "/" menu: the chat commands the host accepts, above the box. */
  #composer { position: relative; }
  #slashMenu { position: absolute; bottom: calc(100% + 6px); left: 0; right: 0; z-index: 60;
               max-height: 260px; overflow-y: auto; padding: 4px;
               border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border, var(--vscode-panel-border)));
               border-radius: 8px;
               background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
               color: var(--vscode-menu-foreground, var(--vscode-foreground));
               box-shadow: 0 2px 10px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.35)); }
  #slashMenu[hidden] { display: none; }
  #slashMenu .menu-item.active {
               background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground));
               color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground, inherit)); }
  #slashMenu .menu-item.active .mi-hint { color: inherit; opacity: 0.85; }
  /* The answer to a slash command: outside the transcript, never sent to the model. */
  .command-output { margin: 8px 0; padding: 6px 10px; border-radius: 6px;
                    border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border));
                    background: var(--vscode-textBlockQuote-background, transparent); }
  .command-output.err { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
  .command-output .co-title { font-size: 0.8em; opacity: 0.75; margin-bottom: 4px; }
  .command-output pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
                        font-family: var(--vscode-editor-font-family); font-size: 0.85em; }
  .menu-item { display: flex; align-items: flex-start; gap: 8px; width: 100%; box-sizing: border-box;
               padding: 6px 8px; border: none; border-radius: 5px; cursor: pointer; text-align: left;
               background: transparent; color: inherit; font: inherit; font-size: 0.92em; }
  .menu-item:hover:not(:disabled), .menu-item:focus:not(:disabled) {
               background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground));
               color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground, inherit)); }
  .menu-item:disabled { cursor: default; opacity: 0.6; }
  .mi-icon { flex: none; width: 1.3em; text-align: center; }
  .mi-text { display: flex; flex-direction: column; min-width: 0; }
  .mi-hint { font-size: 0.85em; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
  .menu-item:hover:not(:disabled) .mi-hint, .menu-item:focus:not(:disabled) .mi-hint { color: inherit; opacity: 0.85; }
  #profileMode, #permissionMode, #sshMode { max-width: 140px; min-width: 0;
                    border: 1px solid transparent; border-radius: 6px; cursor: pointer;
                    color: var(--vscode-descriptionForeground); background: transparent;
                    font-size: 0.78em; padding: 2px 3px; }
  #profileMode:hover, #permissionMode:hover, #sshMode:hover {
                    color: var(--vscode-foreground); background: var(--vscode-list-hoverBackground); }
  #profileMode option, #permissionMode option, #sshMode option {
                    background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); }
  #permissionMode[data-mode="allow"] { color: var(--vscode-notificationsWarningIcon-foreground, #cca700); }
  #profileMode:disabled, #permissionMode:disabled, #sshMode:disabled { opacity: 0.55; }
  .approval-detail { margin: 6px 0; padding: 6px; border-radius: 5px;
                     white-space: pre-wrap; overflow-wrap: anywhere;
                     background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.12));
                     font-family: var(--vscode-editor-font-family); font-size: 0.82em; }
  #send { width: 28px; height: 28px; padding: 0; margin-left: 4px; border: none;
          border-radius: 50%; cursor: pointer; flex: none;
          background: var(--vscode-button-background);
          color: var(--vscode-button-foreground); font-size: 0.95em; line-height: 28px; }
  #send:hover { background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
  #send:disabled { opacity: 0.5; cursor: default; }
  #stop { width: 28px; height: 28px; padding: 0; margin-left: 4px; flex: none;
          border: 1px solid var(--vscode-errorForeground); border-radius: 50%; cursor: pointer;
          background: transparent; color: var(--vscode-errorForeground); font-size: 0.8em; }
  #stop:disabled { opacity: 0.5; cursor: default; }

  /* Phone browser layout only: keep the composer usable without changing the
     desktop sidebar. The three selectors share one row, so the conversation
     keeps its height when the on-screen keyboard is open; 16 px stops Safari
     from zooming the page when a field takes the focus. */
  @media (pointer: coarse) and (max-width: 600px) {
    body {
      box-sizing: border-box;
      padding: env(safe-area-inset-top) env(safe-area-inset-right)
               env(safe-area-inset-bottom) env(safe-area-inset-left);
    }
    #input { font-size: 16px; }
    #composerBar {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      align-items: center;
    }
    #composerBar .info { display: none; }
    #profileMode { grid-column: 1; grid-row: 1; }
    #permissionMode { grid-column: 2; grid-row: 1; }
    #sshMode { grid-column: 3; grid-row: 1; }
    .plus-wrap { grid-column: 1; grid-row: 2; }
    #profileMode, #permissionMode, #sshMode {
      width: 100%;
      max-width: none;
      min-width: 0;
      box-sizing: border-box;
      font-size: 16px;
      padding: 6px;
      text-overflow: ellipsis;
    }
    #stop { grid-column: 2; grid-row: 2; justify-self: end; }
    #send {
      grid-column: 3;
      grid-row: 2;
      justify-self: end;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-left: 0;
    }
    #send[hidden] { display: inline-flex; }
  }
</style>
</head>
<body data-writes-policy="${escapeHtml(writesPolicy)}" data-ai-system="localharness" data-ai-interaction="true">
  <div id="dropHint" role="status" hidden>Drop images to attach</div>
  <div id="topbar">
    <!-- Status pills live in their own container: the status handler wipes
         and rebuilds it, and must never take the chat controls with it. -->
    <div id="statusArea"><span class="plain" id="statusText">connecting…</span></div>
    <span class="spacer"></span>
    <!-- The plan of the task in hand, hidden until the model files one. Its
         dropdown is the last child of the top bar, so it anchors under it. -->
    <button class="topbtn" id="planBtn" type="button" title="The model's plan for this task"
            aria-haspopup="true" aria-expanded="false" aria-controls="planPanel" hidden>Plan</button>
    <button class="topbtn" id="transcriptBtn" title="Open the latest validatable RunEventV1 transcript">Transcript</button>
    <button class="topbtn" id="chatsBtn" title="Chats and background activity">☰</button>
    <button class="topbtn" id="newChatBtn" title="New chat — the current one keeps running">＋</button>
    <div id="planPanel" role="region" aria-label="Model plan for this task" hidden></div>
  </div>
  <!-- Remote mode only: the machine whose files and terminal this chat uses. -->
  <div id="remoteBanner" role="status" hidden></div>
  <!-- The artifacts this chat published; hidden until the first one. -->
  <details id="artifacts" hidden><summary id="artifactsSummary">Artifacts</summary><div id="artifactList"></div></details>
  <!-- The starting page: what the chat on screen shows while it holds nothing.
       Continue one of the recent chats below, or use the composer for the
       first message of a new one. Only this page, the chat list and the log
       own that space, and only one of them at a time (see webview/main.ts). -->
  <div id="welcome">
    <h1>LocalHarness</h1>
    <p class="welcome-lead">Chat and tools against the model endpoint you configured, with the files and terminal of this workspace. Continue a chat below, or write the first message of a new one.</p>
    ${configNotice ? `<p class="welcome-config" role="note">${escapeHtml(configNotice)}</p>` : ""}
    <div class="welcome-actions">
      <button id="welcomeNewBtn" class="primary" type="button">Start a new chat</button>
      <button id="welcomeOpenBtn" type="button">Open another chat…</button>
    </div>
    <div class="welcome-section">Recent chats</div>
    <div id="welcomeChats"></div>
  </div>
  <div id="chatPanel" hidden></div>
  <!-- Hidden until the host says this chat holds something: the starting page
       is what an empty chat looks like, and an empty chat is never written. -->
  <div id="logWrap" hidden>
    <div id="log"></div>
    <!-- Shown only while the reader has scrolled away from the newest
         output; the renderer owns its hidden state. -->
    <button id="toBottom" title="Jump to the newest output" hidden>↓</button>
  </div>
  <div id="composerWrap">
    <p class="ai-notice">Assistant messages are AI-generated and may be wrong. Review commands and verified changes.</p>
    <div id="composer">
      <div id="slashMenu" role="listbox" aria-label="Chat commands" hidden></div>
      <textarea id="input" rows="2" placeholder="Ask anything — '/' lists commands, '@' adds a file, paste or drop an image"></textarea>
      <div id="thumbs" hidden></div>
      <div id="composerBar">
        <div class="plus-wrap">
          <button id="plusBtn" type="button" title="Add files, mentions or images"
                  aria-label="Add files, mentions or images"
                  aria-haspopup="menu" aria-expanded="false" aria-controls="composerMenu">+</button>
          <div id="composerMenu" role="menu" aria-label="Add to the message" hidden>
            <button id="fileBtn" class="menu-item" type="button" role="menuitem" tabindex="-1">
              <span class="mi-icon" aria-hidden="true">📄</span>
              <span class="mi-text"><span>Attach workspace files…</span><span class="mi-hint" id="fileHint">File picker; added as @ mentions</span></span>
            </button>
            <button id="mentionBtn" class="menu-item" type="button" role="menuitem" tabindex="-1">
              <span class="mi-icon" aria-hidden="true">@</span>
              <span class="mi-text"><span>Mention a project file…</span><span class="mi-hint" id="mentionHint">Search the workspace by name</span></span>
            </button>
            <button id="attachBtn" class="menu-item" type="button" role="menuitem" tabindex="-1" disabled>
              <span class="mi-icon" aria-hidden="true">🖼</span>
              <span class="mi-text"><span>Upload image…</span><span class="mi-hint" id="attachHint">Checking image support…</span></span>
            </button>
            <button id="pasteBtn" class="menu-item" type="button" role="menuitem" tabindex="-1" disabled>
              <span class="mi-icon" aria-hidden="true">📋</span>
              <span class="mi-text"><span>Paste screenshot</span><span class="mi-hint" id="pasteHint">From the clipboard; Ctrl+V in the message works too</span></span>
            </button>
          </div>
        </div>
        <span class="info" id="composerInfo">writes: ${escapeHtml(writesPolicy)} — ${escapeHtml(workspaceRoot)}</span>
        <select id="profileMode" title="Switch profile: the conversation follows" disabled>
          <option>Loading profiles…</option>
        </select>
        <select id="permissionMode" title="Permissions for this chat">
          <option value="profile">Profile: the profile's policy</option>
          <option value="ask">Ask: before each write or command</option>
          <option value="allow">Allow: approve for me</option>
          <option value="deny">Deny: no writes, terminal or MCP</option>
        </select>
        <select id="sshMode" title="SSH, SCP and SFTP are blocked unless the profile or this chat allows them">
          <option value="profile">SSH: profile</option>
          <option value="allow">SSH: allow</option>
          <option value="deny">SSH: block</option>
        </select>
        <button id="stop" title="Stop — cancel this turn" hidden>■</button>
        <button id="send" title="Send (Enter)">↑</button>
      </div>
    </div>
    <input type="file" id="fileInput" accept="image/*" multiple hidden>
  </div>
<script nonce="${nonce}" src="${escapeHtml(scriptUri)}"></script>
</body>
</html>`;
}

/** Escape every HTML-significant character accepted in interpolated host text. */
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
