/**
 * The few functions the host runs inside the page, through
 * Runtime.callFunctionOn (with `this` bound to an element) or Runtime.evaluate.
 *
 * Each one starts with a `/*lh:<name>*\/` marker: it names the function in a
 * CDP trace, and it is what the scripted browser of the tests answers to, so
 * the tests exercise the same calls as a real browser without executing page
 * JavaScript. None of them changes the page's DOM except where the action is
 * the change (selecting a native option, selecting a field's text).
 */

/** Default selectors of clickable elements the accessibility tree misses (PrimeNG first). */
export const SUPPLEMENT_SELECTORS = [
  "input[type=file]",
  "input[type=password]",
  "[onclick]",
  '[tabindex]:not([tabindex="-1"]):not(input):not(button):not(a):not(select):not(textarea)',
  ".p-datepicker-trigger",
  ".p-paginator-page",
  ".p-paginator-next",
  ".p-paginator-prev",
  ".p-sortable-column",
  ".p-row-toggler",
  ".p-fileupload-choose",
  ".p-dialog-header-close",
  ".p-select-dropdown",
  ".p-dropdown-trigger",
  ".p-tree-toggler",
  ".p-accordion-header",
];

/** At most this many supplement elements are looked at per snapshot. */
export const MAX_SUPPLEMENT = 150;

export const ELEMENT_INFO = `function(){/*lh:elementInfo*/
  const tag = String(this.tagName || "").toLowerCase();
  const type = String(this.type || "").toLowerCase();
  const nonText = ["button","submit","checkbox","radio","file","reset","image","range","color"];
  return {
    tag, type,
    password: tag === "input" && type === "password",
    file: tag === "input" && type === "file",
    select: tag === "select",
    multiple: !!this.multiple,
    connected: !!this.isConnected,
    editable: tag === "textarea" || (tag === "input" && !nonText.includes(type)) || !!this.isContentEditable,
  };
}`;

export const SELECT_ALL = `function(){/*lh:selectAll*/
  if (typeof this.focus === "function") this.focus();
  if (typeof this.select === "function") { this.select(); return true; }
  if (this.isContentEditable) {
    const range = document.createRange(); range.selectNodeContents(this);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return true;
  }
  return false;
}`;

export const READ_VALUE = `function(){/*lh:readValue*/
  if (this.tagName === "SELECT") return { kind: "select", labels: [...this.selectedOptions].map(o => o.label.trim()) };
  if (this.type === "password") return { kind: "password", length: String(this.value || "").length };
  if (this.type === "file") return { kind: "file", files: this.files ? this.files.length : 0, names: this.files ? [...this.files].map(f => f.name) : [] };
  if (this.type === "checkbox" || this.type === "radio") return { kind: "checked", checked: !!this.checked };
  if ("value" in this) return { kind: "value", value: String(this.value) };
  return { kind: "text", value: String(this.innerText || "").slice(0, 500) };
}`;

/**
 * The files a file input holds when its `change` event fires (null after `timeoutMs`). Components such as PrimeNG
 * FileUpload take the files in their change handler and then empty the input, so a read after the fact says 0.
 * The listener is the capturing one, so it runs before the page's own handler.
 */
export const FILES_ON_CHANGE = `function(timeoutMs){/*lh:filesOnChange*/
  return new Promise((resolve) => {
    const on = () => {
      clearTimeout(timer); this.removeEventListener("change", on, true);
      resolve({ kind: "file", files: this.files ? this.files.length : 0, names: this.files ? [...this.files].map(f => f.name) : [] });
    };
    const timer = setTimeout(() => { this.removeEventListener("change", on, true); resolve(null); }, timeoutMs);
    this.addEventListener("change", on, true);
  });
}`;

export const SELECT_NATIVE = `function(labels){/*lh:selectNative*/
  const norm = s => String(s).replace(/\\s+/g, " ").trim().toLowerCase();
  const options = [...this.options];
  const missing = [];
  const chosen = [];
  for (const label of labels) {
    const option = options.find(o => norm(o.label) === norm(label)) || options.find(o => norm(o.value) === norm(label));
    if (option) chosen.push(option); else missing.push(label);
  }
  if (missing.length === 0) {
    if (this.multiple) for (const o of options) o.selected = chosen.includes(o);
    else if (chosen[0]) this.value = chosen[0].value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return { missing, available: options.slice(0, 30).map(o => o.label.trim()) };
}`;

/**
 * The visible container of a visually hidden control (PrimeNG MultiSelect and others keep the focusable
 * `role=combobox` input in a 1x1 clipped `.p-hidden-accessible` box): the element to click instead. Null when the
 * element is drawn normally, or not rendered at all (display:none must stay NOT_VISIBLE, not click a parent).
 */
export const VISIBLE_CONTAINER = `function(){/*lh:visibleContainer*/
  if (this.getClientRects().length === 0) return null;
  const r = this.getBoundingClientRect();
  if (r.width > 2 && r.height > 2) return null;
  let e = this.parentElement;
  for (let i = 0; e && i < 6; i += 1, e = e.parentElement) {
    const b = e.getBoundingClientRect();
    if (b.width >= 4 && b.height >= 4 && getComputedStyle(e).visibility !== "hidden") return e;
  }
  return null;
}`;

export const HIT_CHECK = `function(hit){/*lh:hitCheck*/
  if (!hit) return { ok: false, cover: "nothing (outside the viewport)" };
  if (hit === this || this.contains(hit)) return { ok: true };
  const label = hit.closest ? hit.closest("label") : null;
  if (label && (label.control === this || label.contains(this))) return { ok: true };
  const d = e => String(e.tagName || "").toLowerCase() + (e.id ? "#" + e.id : "") +
    (e.classList && e.classList.length ? "." + [...e.classList].slice(0, 3).join(".") : "");
  const role = hit.getAttribute ? hit.getAttribute("role") : null;
  const text = String(hit.innerText || "").trim().slice(0, 40);
  return { ok: false, cover: d(hit) + (role ? " role=" + role : "") + (text ? ' "' + text + '"' : "") };
}`;

/** Evaluated with the selectors appended as a JSON array: returns the matching elements. */
export function supplementExpression(selectors: readonly string[]): string {
  return `(function(selectors){/*lh:supplement*/
  const out = []; const seen = new Set();
  for (const selector of selectors) {
    let found; try { found = document.querySelectorAll(selector); } catch (e) { continue; }
    for (const el of found) {
      if (seen.has(el) || out.length >= ${MAX_SUPPLEMENT}) continue;
      seen.add(el);
      const always = el.matches("input[type=file],input[type=password]");
      if (!always) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === "hidden") continue;
      }
      out.push(el);
    }
  }
  return out;
})(${JSON.stringify(selectors)})`;
}

export const SUPPLEMENT_INFO = `function(){/*lh:supplementInfo*/
  const modals = [...document.querySelectorAll('[aria-modal="true"]')];
  const modal = modals[modals.length - 1];
  const label = e => {
    const aria = e.getAttribute("aria-label"); if (aria) return aria;
    if (e.labels && e.labels[0]) return e.labels[0].innerText.trim();
    if (e.title) return e.title;
    if (e.placeholder) return e.placeholder;
    const text = String(e.innerText || "").replace(/\\s+/g, " ").trim(); if (text) return text.slice(0, 60);
    const icon = [...(e.classList || [])].find(c => /^pi-|^fa-|icon/.test(c));
    return icon ? "icon " + icon : String(e.tagName || "").toLowerCase();
  };
  return this.map(e => ({
    kind: e.matches("input[type=file]") ? "file" : e.matches("input[type=password]") ? "password" : "clickable",
    name: label(e), inModal: !!modal && modal.contains(e),
    required: !!e.required, disabled: !!e.disabled, multiple: !!e.multiple,
    sort: e.getAttribute("aria-sort") || "",
  }));
}`;

export const PAGE_TEXT = `(function(){/*lh:pageText*/
  return { text: document.body ? String(document.body.innerText).slice(0, 200000) : "", url: location.href, title: document.title };
})()`;

export const PAGE_INFO = `(function(){/*lh:pageInfo*/ return { url: location.href, title: document.title }; })()`;
