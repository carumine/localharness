#!/usr/bin/env node
/**
 * The browser tools against a real Angular + PrimeNG application (an order
 * management page: p-password, p-autocomplete with server suggestions, p-select
 * with filter in a body overlay, p-multiselect, p-datepicker, p-inputnumber,
 * p-checkbox, p-radiobutton, p-fileupload, p-table with 200 rows, paginator,
 * sort and column filter, p-dialog, p-toast, reactive validation). The app is
 * not in this repository: point LOCALHARNESS_PRIMENG_URL at a running build
 * whose server records what it receives at GET /__log and clears it at POST
 * /__reset (login outcome without the password, order JSON, sha256 of uploads).
 *
 * The script acts like a model: every element is found in what
 * browser_snapshot or an action result shows (accessible names and refs), no
 * CSS selector. Assertions are on the data the server received, not only on
 * the page.
 *
 * Exit codes: 0 every assertion held; 1 an assertion failed; 2 NOT VERIFIED —
 * no browser or no app, so nothing ran.
 *
 *   LOCALHARNESS_PRIMENG_URL=http://127.0.0.1:47331/ npm run smoke:primeng
 *   LOCALHARNESS_PRIMENG_PASSWORD=...   # the password the app server expects
 *   LOCALHARNESS_BROWSER=/path/to/chrome, LOCALHARNESS_BROWSER_HEADED=1 as in run.mjs
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const DIST = join(ROOT, "packages", "tools-node", "dist");
const MAX_CHARS = 6_000;

if (!existsSync(join(DIST, "index.js"))) {
  console.error("smoke:primeng: packages/tools-node/dist is missing; run npm run build first");
  process.exit(1);
}
const appUrl = process.env.LOCALHARNESS_PRIMENG_URL;
if (!appUrl) {
  console.log("smoke:primeng: NOT VERIFIED — LOCALHARNESS_PRIMENG_URL is not set (no app to test)");
  console.log("smoke:primeng: exit 2 (nothing was run)");
  process.exit(2);
}
const APP = new URL(appUrl);
const PASSWORD = process.env.LOCALHARNESS_PRIMENG_PASSWORD ?? "Fake-PrimeNG-Pass-2026";

const { findBrowser } = await import(pathToFileURL(join(DIST, "browser", "cdp", "launch.js")).href);
const { BrowserSessionManager, createBrowserTools } = await import(pathToFileURL(join(DIST, "index.js")).href);

let found;
try {
  found = findBrowser(process.env.LOCALHARNESS_BROWSER ? { executable: process.env.LOCALHARNESS_BROWSER } : {});
} catch (error) {
  console.log(`smoke:primeng: NOT VERIFIED — ${error instanceof Error ? error.message : String(error)}`);
  console.log("smoke:primeng: exit 2 (no browser on this machine; nothing was run)");
  process.exit(2);
}
const server = async (path, init) => {
  const response = await fetch(new URL(path, APP), init);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
};
try {
  await server("/__reset", { method: "POST" });
} catch (error) {
  console.log(`smoke:primeng: NOT VERIFIED — the app at ${APP.href} does not answer /__reset (${error instanceof Error ? error.message : String(error)})`);
  console.log("smoke:primeng: exit 2 (nothing was run)");
  process.exit(2);
}
console.log(`smoke:primeng: using ${found.path} on ${APP.href}`);

const config = {
  headless: process.env.LOCALHARNESS_BROWSER_HEADED !== "1",
  allowedOrigins: ["loopback"],
  allowLiteralPasswords: false,
  ignoreHttpsErrors: false,
  outputDir: "artifacts/browser",
  snapshotMaxChars: MAX_CHARS,
  settleMs: 300,
  settleMaxMs: 3_000,
  idleCloseMs: 600_000,
  extraInteractive: [],
};

const results = [];
const steps = [];
const measures = { snapshotBytes: [], actionBytes: [], actionMs: [] };
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail: ok ? "" : String(detail).slice(0, 1_500) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail && !ok ? ` — ${String(detail).slice(0, 1_500)}` : ""}`);
}
const bytes = (text) => Buffer.byteLength(text, "utf8");

const root = await mkdtemp(join(tmpdir(), "localharness-primeng-"));
const workspace = join(root, "workspace");
await mkdir(join(workspace, "docs"), { recursive: true });
const attachment = Buffer.from("%PDF-1.4\n% delivery note for the PrimeNG run\n");
await writeFile(join(workspace, "docs", "ddt.pdf"), attachment);
await writeFile(join(root, "fuori.pdf"), "outside the workspace");
process.env.E2E_PRIMENG_PASSWORD = PASSWORD;
const outputs = [];

const manager = new BrowserSessionManager({ workspaceRoot: workspace, config, locate: () => found });
const tools = new Map(createBrowserTools(manager).map((tool) => [tool.spec.name, tool]));
async function call(name, args = {}, label = "") {
  const started = Date.now();
  const raw = await tools.get(name).execute(args);
  const ms = Date.now() - started;
  const text = raw.observations.map((o) => o.message).join("\n");
  outputs.push(text);
  steps.push({ tool: name, label, ms, bytes: bytes(text), error: raw.error?.code ?? "", text });
  if (name === "browser_snapshot" && !raw.error) measures.snapshotBytes.push(bytes(text));
  else if (!["browser_open", "browser_wait", "browser_logs", "browser_report", "browser_close"].includes(name) && !raw.error) {
    measures.actionBytes.push(bytes(text));
    measures.actionMs.push(ms);
  }
  return { ...raw, text, ms };
}
/** The ref on the first line matching `pattern` (a string is looked for as-is). */
const refIn = (text, pattern) => {
  const test = typeof pattern === "string" ? (line) => line.includes(pattern) : (line) => pattern.test(line);
  const line = text.split("\n").find(test);
  return line ? /\[(e\d+)\]/u.exec(line)?.[1] : undefined;
};
const lineOf = (text, pattern) => text.split("\n").find((line) => (typeof pattern === "string" ? line.includes(pattern) : pattern.test(line))) ?? "";
const rowsOf = (text) => text.split("\n").filter((line) => /^\s*row "/u.test(line)).map((line) => /row "(.*)"$/u.exec(line.trim())?.[1] ?? "");
async function need(name, text, pattern) {
  const ref = refIn(text, pattern);
  if (ref === undefined) throw new Error(`${name}: no line matches ${pattern}\n${text}`);
  return ref;
}

let log;
try {
  // --- Login: p-password with the secret, the literal password refused.
  const opened = await call("browser_open", { url: APP.href, wait_ready_ms: 10_000 }, "open the app");
  check("open the app", !opened.error, opened.text);
  let snap = await call("browser_snapshot", {}, "login page");
  check("the login button is disabled before typing", /button "Accedi" \[e\d+\] disabled/u.test(snap.text), snap.text);
  const pwRef = await need("password", snap.text, /textbox "Password" \[e\d+\] password/u);
  const literal = await call("browser_type", { ref: pwRef, text: "not-the-secret" }, "literal password refused");
  check("refuse literal text in the p-password field", literal.error?.code === "PASSWORD_AS_TEXT", literal.text);
  const user = await call("browser_type", { ref: await need("user", snap.text, 'textbox "Utente"'), text: "mario.rossi" }, "type the user");
  check("type the user (pInputText)", !user.error && /read back: "mario.rossi"/u.test(user.text), user.text);
  const pw = await call("browser_type", { ref: pwRef, secret: "E2E_PRIMENG_PASSWORD" }, "type the password secret");
  check("type the p-password by secret name; the button enables", !pw.error && /secret, value not shown/u.test(pw.text) && /button "Accedi" \[e\d+\]: disabled →/u.test(pw.text), pw.text);
  const login = await call("browser_click", { ref: await need("login", snap.text, 'button "Accedi"') }, "click Accedi");
  check("log in: POST /api/login 200 in the result", !login.error && /POST \/api\/login 200/u.test(login.text), login.text);
  log = await server("/__log");
  check("the server saw the right password (length only)", log.logins.at(-1)?.ok === true && log.logins.at(-1)?.passwordLength === PASSWORD.length, JSON.stringify(log.logins));

  // --- The page: form and table under the snapshot ceiling.
  snap = await call("browser_snapshot", {}, "order page");
  check(`order page snapshot under ${MAX_CHARS} characters`, bytes(snap.text) <= MAX_CHARS, `${bytes(snap.text)} B`);
  check("the table shows header, row count and the column filter", /table \[e\d+\] 10 rows columns: Numero \| Cliente \| Data \| Totale \| Stato/u.test(snap.text) && /textbox "Filtra cliente"/u.test(snap.text), snap.text);
  check("the save button is disabled while the form is invalid", /button "Salva ordine" \[e\d+\] disabled/u.test(snap.text), lineOf(snap.text, "Salva ordine"));
  check("icon-font glyphs do not reach names", !/[-]/u.test(snap.text), lineOf(snap.text, "Salva"));
  const tableRef = await need("table", snap.text, /^\s*table \[e\d+\]/u);

  // --- Table: sort, paginate, filter.
  const sortAsc = await call("browser_click", { ref: await need("sort", snap.text, /clickable "Numero"/u) }, "sort by Numero");
  check("sort a p-table column: the header says ascending", !sortAsc.error && /sort=ascending/u.test(sortAsc.text), sortAsc.text);
  const sortDesc = await call("browser_click", { ref: refIn(snap.text, /clickable "Numero"/u) }, "sort by Numero again");
  check("sort again: descending", !sortDesc.error && /sort=descending/u.test(sortDesc.text), sortDesc.text);
  let table = await call("browser_snapshot", { scope: tableRef }, "table, scoped");
  check("descending order reaches the rows", rowsOf(table.text)[0]?.startsWith("ORD-0200"), rowsOf(table.text).slice(0, 2).join(" / "));
  const nextPage = await call("browser_click", { ref: await need("next page", snap.text, 'button "Next Page"') }, "next page");
  check("paginate: Next Page", !nextPage.error, nextPage.text);
  table = await call("browser_snapshot", { scope: tableRef }, "table, page 2");
  check("page 2 starts at ORD-0190", rowsOf(table.text)[0]?.startsWith("ORD-0190"), rowsOf(table.text).slice(0, 2).join(" / "));
  const filterRef = await need("column filter", table.text, 'textbox "Filtra cliente"');
  const filtered = await call("browser_type", { ref: filterRef, text: "Moda", submit: true }, "column filter Moda");
  check("type in the column filter", !filtered.error && /read back: "Moda"/u.test(filtered.text), filtered.text);
  table = await call("browser_snapshot", { scope: tableRef }, "table, filtered");
  const modaRows = rowsOf(table.text);
  check("the filter keeps only Moda Italia", modaRows.length > 0 && modaRows.every((row) => row.includes("Moda Italia")), modaRows.join(" / "));
  const cleared = await call("browser_type", { ref: filterRef, text: "" }, "clear the column filter");
  check("clear the column filter", !cleared.error, cleared.text);

  // --- The form.
  snap = await call("browser_snapshot", {}, "form");
  const ac = await call("browser_type", { ref: await need("cliente", snap.text, 'combobox "Cliente"'), text: "Fon" }, "autocomplete: type Fon");
  check("autocomplete: typing asks the server", !ac.error && /GET \/api\/clienti/u.test(ac.text), ac.text);
  const suggested = await call("browser_wait", { text: "Fonderie Demo", check: "suggestion shown", timeout_ms: 5_000 }, "wait for the suggestion");
  check("autocomplete: the 300 ms suggestion appears", !suggested.error, suggested.text);
  let overlay = await call("browser_snapshot", { filter: "Fonderie" }, "suggestions");
  const pick = await call("browser_click", { ref: await need("suggestion", overlay.text, 'option "Fonderie Demo"') }, "click the suggestion");
  check("autocomplete: click the suggestion", !pick.error && /combobox "Cliente" \[e\d+\]: .*value="Fonderie Demo"/u.test(pick.text), pick.text);

  const rif = await need("riferimento", snap.text, 'textbox "Riferimento"');
  const bad = await call("browser_type", { ref: rif, text: "rif" }, "invalid Riferimento");
  check("validation: the error message appears", /appeared alert "Riferimento: Solo maiuscole, cifre e trattini"/u.test(bad.text), bad.text);
  const good = await call("browser_type", { ref: rif, text: "RIF-2026-77" }, "valid Riferimento");
  check("validation: the error goes when the value is valid", /gone alert "Riferimento:/u.test(good.text), good.text);
  const email = await call("browser_type", { ref: await need("email", snap.text, 'textbox "Email di conferma"'), text: "ordini@example.com" }, "email");
  check("type the email", !email.error, email.text);

  // p-select with filter, overlay appended to body: open, filter, click.
  const selectRef = await need("magazzino", snap.text, 'combobox "Scegli il magazzino"');
  const openSelect = await call("browser_click", { ref: selectRef }, "open p-select");
  check("p-select: the overlay opens with a filter", !openSelect.error && /expanded/u.test(openSelect.text), openSelect.text);
  overlay = await call("browser_snapshot", { filter: "searchbox" }, "p-select filter box");
  const searchRef = await need("filter box", overlay.text, /^\s*searchbox/u);
  const typedFilter = await call("browser_type", { ref: searchRef, text: "Ver" }, "p-select: filter Ver");
  check("p-select: type in the filter", !typedFilter.error, typedFilter.text);
  overlay = await call("browser_snapshot", { filter: "option" }, "p-select options");
  const options = overlay.text.split("\n").filter((line) => /^\s*option "/u.test(line));
  check("p-select: the filter narrows the options", options.length >= 1 && options.length <= 3 && options.some((line) => line.includes('"Verona"')), overlay.text);
  const chose = await call("browser_click", { ref: await need("Verona", overlay.text, 'option "Verona"') }, "p-select: click Verona");
  check("p-select: the choice shows in the combobox", !chose.error && /value="Verona"/u.test(chose.text), chose.text);

  const multi = await call("browser_select", { ref: await need("categorie", snap.text, 'combobox "Categorie"'), options: ["Arredo", "Ricambi"] }, "p-multiselect");
  check("p-multiselect: browser_select with two options", !multi.error && /value="Arredo,Ricambi"/u.test(multi.text), multi.text);

  const dateRef = await need("data", snap.text, 'combobox "Data di consegna"');
  const date = await call("browser_type", { ref: dateRef, text: "15/12/2026" }, "p-datepicker: type");
  check("p-datepicker: type the date", !date.error && /read back: "15\/12\/2026"/u.test(date.text), date.text);
  const qty = await call("browser_type", { ref: await need("quantita", snap.text, 'spinbutton "Quantità"'), text: "250" }, "p-inputnumber");
  check("p-inputnumber: type 250", !qty.error && /read back: "250"/u.test(qty.text), qty.text);
  check("p-datepicker: the date survives the blur", !/Data di consegna: Campo obbligatorio/u.test(qty.text) && !/combobox "Data di consegna" \[e\d+\]: value="15\/12\/2026"[^;]*→ empty/u.test(qty.text), qty.text);

  const urgent = await call("browser_click", { ref: await need("urgente", snap.text, 'checkbox "Urgente"') }, "p-checkbox");
  check("p-checkbox: checked", /checkbox "Urgente" \[e\d+\]: unchecked → checked/u.test(urgent.text), urgent.text);
  const radio = await call("browser_click", { ref: await need("express", snap.text, 'radio "Express"') }, "p-radiobutton");
  check("p-radiobutton: checked", /radio "Express" \[e\d+\]: unchecked → checked/u.test(radio.text), radio.text);
  await call("browser_type", { ref: await need("note", snap.text, 'textbox "Note"'), text: "Consegna al piano terra" }, "note");

  const uploadRef = await need("allegato", snap.text, 'button "Allega documento"');
  const outsideUpload = await call("browser_upload", { ref: uploadRef, paths: ["../fuori.pdf"] }, "upload outside refused");
  check("refuse an upload from outside the workspace", outsideUpload.error?.code === "PATH_OUTSIDE_WORKSPACE", outsideUpload.text);
  const upload = await call("browser_upload", { ref: uploadRef, paths: ["docs/ddt.pdf"] }, "p-fileupload basic");
  check("p-fileupload (basic): the file reaches the input", !upload.error && /ddt\.pdf/u.test(upload.text), upload.text);

  const terms = await call("browser_click", { ref: await need("termini", snap.text, 'checkbox "Accetto le condizioni di fornitura"') }, "terms");
  check("the last required field enables the save button", /button "Salva ordine" \[e\d+\]: disabled →/u.test(terms.text), terms.text);

  // --- Save: confirmation dialog, slow request with spinner, toast.
  const save = await call("browser_click", { ref: await need("salva", snap.text, 'button "Salva ordine"') }, "click Salva ordine");
  check("p-dialog: the confirmation opens", !save.error && /opened dialog "Conferma ordine"/u.test(save.text), save.text);
  const modal = await call("browser_snapshot", {}, "confirmation dialog");
  check("p-dialog: only the modal is shown", /modal dialog open/u.test(modal.text) && !/Elenco ordini/u.test(modal.text), modal.text);
  const confirm = await call("browser_click", { ref: await need("conferma", modal.text, 'button "Conferma"') }, "click Conferma");
  check(
    "confirm: the dialog closes; the action waits for the upload and the 800 ms save",
    !confirm.error && /closed dialog "Conferma ordine"/u.test(confirm.text) && /POST \/api\/upload 200/u.test(confirm.text) && /POST \/api\/ordini 200/u.test(confirm.text),
    confirm.text,
  );
  check("p-toast: the toast is in the changed line of the click", /appeared alert "Ordine salvato Numero ORD-\d+"/u.test(confirm.text), confirm.text);
  const toast = await call("browser_wait", { text: "Ordine salvato", check: "toast shown", timeout_ms: 8_000 }, "wait for the toast");
  check("p-toast: «Ordine salvato» appears after the 800 ms request", !toast.error, toast.text);
  const saved = await call("browser_wait", { request: "POST /api/ordini", check: "order accepted", timeout_ms: 2_000 }, "wait for POST /api/ordini");
  check("POST /api/ordini 200 seen", !saved.error, saved.text);

  log = await server("/__log");
  const order = log.orders.at(-1);
  const expected = {
    cliente: "Fonderie Demo",
    riferimento: "RIF-2026-77",
    email: "ordini@example.com",
    magazzino: "VERONA",
    categorie: ["Arredo", "Ricambi"],
    consegna: "2026-12-15",
    quantita: 250,
    urgente: true,
    spedizione: "Express",
    note: "Consegna al piano terra",
    termini: true,
  };
  for (const [key, value] of Object.entries(expected)) {
    check(`server: ${key} = ${JSON.stringify(value)}`, JSON.stringify(order?.[key]) === JSON.stringify(value), JSON.stringify(order?.[key]));
  }
  const sha = createHash("sha256").update(attachment).digest("hex");
  const uploaded = log.uploads.find((entry) => entry.id === order?.uploadId);
  check("server: the attachment has the same bytes (sha256) and name", uploaded?.sha256 === sha && uploaded?.name === "ddt.pdf", JSON.stringify(log.uploads));

  // --- The new order in the table, then 200 rows on one page.
  snap = await call("browser_snapshot", {}, "after save");
  const find = await call("browser_type", { ref: await need("column filter", snap.text, 'textbox "Filtra cliente"'), text: "Fonderie", submit: true }, "filter the new order");
  table = await call("browser_snapshot", { scope: tableRef }, "table, new order");
  check("the saved order is in the table", rowsOf(table.text).some((row) => row.startsWith(order?.numero ?? "?")), `${find.text}\n${table.text}`);
  await call("browser_type", { ref: refIn(snap.text, 'textbox "Filtra cliente"'), text: "" }, "clear the filter");
  snap = await call("browser_snapshot", { filter: "combobox" }, "comboboxes before 200 rows");
  const perPage = await call("browser_select", { ref: await need("rows per page", snap.text, /combobox "(10|Rows per page)"/u), option: "200" }, "rows per page 200");
  check("paginator: choose 200 rows per page (p-select in the table)", !perPage.error && /10 → 200 rows/u.test(perPage.text), perPage.text);
  snap = await call("browser_snapshot", {}, "page with 200 rows");
  check(`snapshot with 200 rendered rows under ${MAX_CHARS} characters`, bytes(snap.text) <= MAX_CHARS && /200 rows/u.test(snap.text), `${bytes(snap.text)} B`);
  table = await call("browser_snapshot", { scope: tableRef, max_chars: 20_000 }, "table scoped, 200 rows, max 20000");
  check("scoped table within max_chars 20000", bytes(table.text) <= 20_000, `${bytes(table.text)} B`);

  // --- Logs, report, the password nowhere.
  const logs = await call("browser_logs", { kind: "all", since: "start" }, "logs");
  check("no console error and no failed request in the session", !logs.error && !/\bERROR\b|error:|\b[45]\d\d\b/u.test(logs.text.replace(/0 errors?/gu, "")), logs.text);
  const report = await call("browser_report", { title: "Nuovo ordine PrimeNG", summary: "Login, tabella, form completo, allegato, conferma e salvataggio.", verdict: "passed" }, "report");
  check("write the report", !report.error, report.text);
  const htmlPath = report.changedPaths?.[1] ? join(workspace, report.changedPaths[1].path) : undefined;
  const mdPath = report.changedPaths?.[0] ? join(workspace, report.changedPaths[0].path) : undefined;
  const html = htmlPath ? await readFile(htmlPath, "utf8") : "";
  const md = mdPath ? await readFile(mdPath, "utf8") : "";
  check("the password appears in no observation and no report", ![...outputs, html, md].some((text) => text.includes(PASSWORD)));
  await call("browser_close", {}, "close");
} catch (error) {
  check("run reached the end", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  await manager.closeAll().catch(() => undefined);
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
}

const avg = (list) => (list.length === 0 ? 0 : Math.round(list.reduce((a, b) => a + b, 0) / list.length));
console.log("smoke:primeng: steps (tool | label | ms | result bytes | error)");
for (const step of steps) console.log(`  ${step.tool} | ${step.label} | ${step.ms} | ${step.bytes} | ${step.error}`);
console.log(
  `smoke:primeng: measures — snapshot ${avg(measures.snapshotBytes)} B avg (max ${Math.max(0, ...measures.snapshotBytes)}), ` +
    `action result ${avg(measures.actionBytes)} B avg (max ${Math.max(0, ...measures.actionBytes)}), ` +
    `action ${avg(measures.actionMs)} ms avg (max ${Math.max(0, ...measures.actionMs)})`,
);
if (process.env.LOCALHARNESS_PRIMENG_OUT) {
  await writeFile(process.env.LOCALHARNESS_PRIMENG_OUT, JSON.stringify({ browser: found.path, results, steps, measures }, null, 2));
}
const failed = results.filter((result) => !result.ok);
console.log(`smoke:primeng: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
