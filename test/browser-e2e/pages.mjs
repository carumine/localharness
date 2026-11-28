/**
 * The two loopback servers of the browser smoke: an application that imitates
 * the structure of a PrimeNG page, and a login page on another origin. No
 * network beyond loopback; the two requests to the outside are there to be
 * blocked by the origin guard.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const appPage = (ssoOrigin) => `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><title>Pratiche</title>
<style>
body { font: 14px sans-serif; margin: 16px; }
.p-dialog-mask { position: fixed; inset: 0; background: rgba(0,0,0,.4); opacity: 0; transition: opacity .3s; z-index: 5; }
.p-dialog-mask.open { opacity: 1; }
[role=dialog] { position: fixed; top: 60px; left: 30%; width: 420px; background: #fff; padding: 16px; z-index: 10;
  transform: translateY(-60px); transition: transform .3s; }
[role=dialog].open { transform: translateY(0); }
#cover { position: absolute; top: 40px; left: 8px; width: 200px; height: 40px; background: rgba(255,0,0,.2); z-index: 3; }
#tipo-list { border: 1px solid #999; margin: 0; padding: 0; list-style: none; }
#tipo-list li { padding: 4px; cursor: pointer; }
</style></head>
<body>
<h1>Pratiche</h1>
<div style="position: relative; height: 48px;">
  <button id="export" type="button" style="position: absolute; top: 44px; left: 16px;">Esporta</button>
  <div id="cover"></div>
</div>
<p style="margin-top: 48px"><button id="new" type="button">Nuova pratica</button></p>
<div id="mask" class="p-dialog-mask" hidden></div>
<div id="dlg" role="dialog" aria-modal="true" aria-labelledby="dlgt" hidden>
  <h2 id="dlgt">Nuova pratica</h2>
  <p><label>Codice fiscale <input id="cf" required></label></p>
  <p><span id="tipo-label">Tipo</span>
    <span id="tipo" role="combobox" aria-labelledby="tipo-label" aria-expanded="false" aria-controls="tipo-list" tabindex="0" class="p-select">Seleziona</span></p>
  <ul id="tipo-list" role="listbox" aria-label="Tipi" hidden><li role="option">Ordinaria</li><li role="option">Urgente</li></ul>
  <p><button id="choose" class="p-fileupload-choose" type="button">Scegli allegato</button>
     <input type="file" id="file" aria-label="Allegato" style="display:none"> <span id="chosen"></span></p>
  <p><button id="save" type="button">Salva</button></p>
</div>
<div id="toast" role="status" aria-live="polite"></div>
<table aria-label="Elenco pratiche"><thead><tr><th>Codice</th><th>Stato</th></tr></thead><tbody id="rows"></tbody></table>
<script>
const rows = document.getElementById("rows");
for (let i = 1; i <= 200; i++) {
  const tr = document.createElement("tr");
  tr.innerHTML = "<td>2026/" + String(i).padStart(3, "0") + "</td><td>" + (i % 3 ? "Aperta" : "Chiusa") + "</td>";
  rows.appendChild(tr);
}
setTimeout(() => document.getElementById("cover").remove(), 1000);
document.getElementById("export").onclick = () => { document.getElementById("toast").textContent = "Export avviato"; };
const mask = document.getElementById("mask"), dlg = document.getElementById("dlg");
document.getElementById("new").onclick = () => {
  mask.hidden = false; dlg.hidden = false;
  requestAnimationFrame(() => { mask.classList.add("open"); dlg.classList.add("open"); });
};
const tipo = document.getElementById("tipo"), list = document.getElementById("tipo-list");
tipo.onclick = () => { tipo.setAttribute("aria-expanded", "true"); setTimeout(() => { list.hidden = false; }, 150); };
for (const li of list.querySelectorAll("li")) li.onclick = () => {
  tipo.textContent = li.textContent; list.hidden = true; tipo.setAttribute("aria-expanded", "false");
};
const file = document.getElementById("file");
document.getElementById("choose").onclick = () => file.click();
file.onchange = () => { document.getElementById("chosen").textContent = file.files[0] ? file.files[0].name : ""; };
document.getElementById("save").onclick = async () => {
  const f = file.files[0];
  const response = await fetch("/api/upload", { method: "POST", headers: { "x-name": f ? f.name : "" }, body: f || "" });
  const body = await response.json();
  mask.hidden = true; dlg.hidden = true;
  document.getElementById("toast").textContent = "Pratica salvata: " + body.name + " " + body.sha256.slice(0, 12);
};
fetch("http://esterno.invalid/track").catch(() => {});
fetch("http://93.184.216.34/pixel").catch(() => {});
</script></body></html>`;

const loginPage = `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><title>Accesso</title></head>
<body><h1>Accesso</h1>
<form method="post" action="/login">
  <p><label>Utente <input name="user" autocomplete="username"></label></p>
  <p><label>Password <input name="password" type="password" autocomplete="current-password"></label></p>
  <p><button type="submit">Accedi</button></p>
</form></body></html>`;

function listen(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

/** Start both servers; `uploads` records what the app received. */
export async function startPages(expectedPassword) {
  const uploads = [];
  const logins = [];
  let appOrigin = "";
  const sso = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(loginPage);
      return;
    }
    if (req.method === "POST" && req.url === "/login") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const ok = form.get("password") === expectedPassword;
        logins.push({ user: form.get("user"), ok });
        res.writeHead(302, { location: ok ? `${appOrigin}/pratiche?token=fake-token-123&state=s1` : "/login" }).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  const app = createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/pratiche")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(appPage(ssoOrigin));
      return;
    }
    if (req.method === "POST" && req.url === "/api/upload") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const record = { name: String(req.headers["x-name"] ?? ""), sha256: createHash("sha256").update(bytes).digest("hex") };
        uploads.push(record);
        setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(record)), 400);
      });
      return;
    }
    res.writeHead(404).end();
  });
  const appPort = await listen(app, "127.0.0.1");
  const ssoPort = await listen(sso, "127.0.0.1");
  appOrigin = `http://localhost:${appPort}`;
  const ssoOrigin = `http://127.0.0.1:${ssoPort}`;
  return {
    appOrigin,
    ssoOrigin,
    uploads,
    logins,
    close: () => Promise.all([new Promise((r) => app.close(r)), new Promise((r) => sso.close(r))]),
  };
}
