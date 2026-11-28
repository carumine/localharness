// Static preview of the VS Code chat, to look at it without VS Code (Firefox headless --screenshot).
// Usage: node scripts/preview-webview.mjs [transcript.jsonl] [output.html]
// Builds an HTML page from webviewHtml(), the dist/webview.js bundle, a fake acquireVsCodeApi, the VS Code
// Dark Modern theme variables and a replay of a transcript's events (plus sample text and metrics).
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const transcript = process.argv[2];
const out = resolve(process.argv[3] ?? join(root, "preview", "chat.html"));
const tmp = mkdtempSync(join(tmpdir(), "lh-preview-"));
await build({ entryPoints: [join(root, "src/view/webviewHtml.ts")], bundle: true, platform: "node", format: "esm",
  outfile: join(tmp, "html.mjs"), logLevel: "silent" });
const { webviewHtml } = await import(pathToFileURL(join(tmp, "html.mjs")).href);
const nonce = "preview";
const script = pathToFileURL(join(root, "dist/webview.js")).href;
let html = webviewHtml(nonce, "/home/user/project", "ask", script);

const theme = `
--vscode-font-family: system-ui, "Ubuntu", sans-serif; --vscode-font-size: 13px;
--vscode-editor-font-family: "Ubuntu Mono", monospace;
--vscode-foreground: #cccccc; --vscode-descriptionForeground: #9d9d9d; --vscode-errorForeground: #f85149;
--vscode-editor-background: #1f1f1f; --vscode-sideBar-background: #181818; --vscode-panel-border: #2b2b2b;
--vscode-editorWidget-background: #202020; --vscode-input-background: #313131; --vscode-input-border: #3c3c3c;
--vscode-input-foreground: #cccccc; --vscode-input-placeholderForeground: #989898;
--vscode-button-background: #0078d4; --vscode-button-foreground: #ffffff; --vscode-button-hoverBackground: #026ec1;
--vscode-button-secondaryBackground: #313131; --vscode-button-secondaryForeground: #cccccc;
--vscode-list-hoverBackground: #2a2d2e; --vscode-list-activeSelectionBackground: #04395e;
--vscode-list-activeSelectionForeground: #ffffff; --vscode-progressBar-background: #0078d4;
--vscode-textLink-foreground: #4daafc; --vscode-textLink-activeForeground: #4daafc;
--vscode-textCodeBlock-background: #2b2b2b; --vscode-textBlockQuote-background: #2b2b2b;
--vscode-textBlockQuote-border: #616161; --vscode-focusBorder: #0078d4; --vscode-badge-background: #616161;
--vscode-badge-foreground: #f8f8f8; --vscode-dropdown-background: #313131; --vscode-dropdown-border: #3c3c3c;
--vscode-dropdown-foreground: #cccccc; --vscode-testing-iconPassed: #73c991; --vscode-charts-green: #89d185;
--vscode-charts-yellow: #cca700; --vscode-charts-red: #f14c4c; --vscode-notificationsWarningIcon-foreground: #cca700;
--vscode-checkbox-border: #3c3c3c; --vscode-scrollbarSlider-background: rgba(121,121,121,.4);`;
html = html.replace("<head>", `<head>\n<style>:root{${theme}} body{background:var(--vscode-sideBar-background);font-size:13px}</style>`);

const events = transcript ? readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const msgs = [
  { type: "status", ok: true, profile: "local-qwen", model: "qwen3.8-flash-local", reportedModel: "qwen3.8-flash-local",
    modelListed: true, contextSize: 196608, supportsImages: false, text: "connected to http://127.0.0.1:8080/v1" },
  { type: "profile_state", profiles: [{ name: "local-qwen" }, { name: "local-glm" }, { name: "local-large" }], active: "local-qwen" },
  { type: "permission_state", mode: "ask" },
  { type: "ssh_state", mode: "profile", sshPolicy: "allow" },
];
for (const e of events) {
  if (e.type === "context_accounting") continue;
  msgs.push({ type: "event", event: e });
}
msgs.push(
  { type: "turn_started" },
  // A plan filed while the turn runs: the top-bar button lights and its
  // dropdown opens over the transcript.
  { type: "event", event: { type: "plan_updated", revision: 2, explanation: "Two steps: read, then verify.", items: [
    { id: "inspect", title: "Read check-gpu.sh and simulate-gpu.sh", status: "done" },
    { id: "table", title: "Write the model table (SM, compute, bus, VRAM)", status: "in_progress" },
    { id: "scenarios", title: "Add the new scenarios to the simulator", status: "pending" },
  ] } },
  { type: "generation_started", contextSize: 196608 },
  { type: "reasoning_delta", text: "I will read the script and the simulator first, then prepare the table of models." },
  { type: "delta", text: "I read `check-gpu.sh` and `simulate-gpu.sh`. Plan:\n\n1. table of models (SM, compute, bus, VRAM);\n2. expected link from the upstream port;\n3. new scenarios in the simulator.\n\n```bash\nbash -n system/check-gpu.sh\n```\n" },
  { type: "generation_progress", metrics: { promptTokens: 29783, contextSize: 196608, outputTokens: 277, elapsedMs: 15200, tokensPerSecond: 32.2, promptPerSecond: 434, ttftMs: 6588 } },
);
const replay = `window.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });`;
const data = JSON.stringify(msgs).split("</").join("<\\/");
const play = `for (const data of ${data}) { try { window.dispatchEvent(new MessageEvent("message", { data })); } catch (e) { const d = document.createElement("pre"); d.style.color = "red"; d.textContent = "ERROR " + data.type + ": " + e; document.body.prepend(d); } }`;
const bundle = readFileSync(join(root, "dist/webview.js"), "utf8").replace(/<\/script/gi, "<\\/script");
html = html.replace(/<script nonce="preview" src="[^"]*"><\/script>/, () => `<script nonce="${nonce}">${replay}\nwindow.addEventListener("error", (e) => { const d = document.createElement("pre"); d.style.color = "red"; d.textContent = "ERROR: " + e.message; document.body.prepend(d); });</script>\n<script nonce="${nonce}">${bundle}</script>`);
const end = html.lastIndexOf("</body>");
html = html.slice(0, end) + `<script nonce="${nonce}">${play}</script>\n` + html.slice(end);
html = html.replace(/script-src 'nonce-preview';/, "script-src 'nonce-preview' file:;");
import { mkdirSync } from "node:fs";
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(out);
