/**
 * The page as the model sees it: Chrome's accessibility tree reduced by the
 * host to what is needed to act or to check, one line per node.
 *
 *   dialog "New case" [e40] modal
 *     textbox "Tax code" [e41] empty required invalid
 *     combobox "Type" [e42] value="Ordinary"
 *     button "Save" [e45] disabled
 *     alert "The tax code is required"
 *
 * Three reductions: only interactive elements, named containers and messages
 * (mode `interactive`); an open modal dialog hides the inert page behind it;
 * tables show their header, their row count and five rows, lists thirty items,
 * and the rest is reached with `scope`. References `eN` are bound to the CDP
 * backendNodeId by the RefRegistry, whose counter never restarts: an old
 * reference can never name a new node.
 *
 * Pure functions over plain data, so the reduction is tested without a browser
 * and could sit on top of another driver.
 */

/** One node of `Accessibility.getFullAXTree`, as much of it as is read. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** What the DOM supplement found: elements the accessibility tree misses or misreads. */
export interface DomExtra {
  backendNodeId: number;
  kind: "file" | "password" | "clickable";
  name: string;
  /** Inside the open modal dialog, when there is one. */
  inModal: boolean;
  required?: boolean;
  disabled?: boolean;
  multiple?: boolean;
  /** aria-sort of a sortable column header, when not "none". */
  sort?: string;
}

export type SnapshotMode = "interactive" | "text" | "full";

const INTERACTIVE = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "file",
  "clickable",
]);
/** Shown always: they frame what is inside. */
const FRAMES = new Set(["dialog", "alertdialog", "table", "grid", "treegrid", "heading"]);
/** Shown when they have a name. */
const NAMED_CONTAINERS = new Set(["form", "navigation", "tablist", "menu", "menubar", "list", "tree", "region", "group"]);
const MESSAGES = new Set(["alert", "status", "log"]);
const TEXT = new Set(["StaticText", "paragraph", "cell", "gridcell", "listitem", "rowheader", "columnheader"]);
const SKIP_IN_FULL = new Set(["generic", "none", "InlineTextBox", "LineBreak", "RootWebArea", "presentation"]);
const TABLES = new Set(["table", "grid", "treegrid"]);
const LISTS = new Set(["list", "listbox", "menu", "tree", "tablist", "menubar"]);
const ROLE_ALIASES: Record<string, string> = { ComboBoxSelect: "combobox", PopUpButton: "combobox", MenuListPopup: "listbox" };

export const TABLE_ROWS_SHOWN = 5;
export const LIST_ITEMS_SHOWN = 30;
const NAME_CHARS = 100;
const VALUE_CHARS = 80;
const ROW_CHARS = 140;

/** Icon-font glyphs (PrimeIcons, Font Awesome) are private-use characters that Chrome puts in names from CSS content. */
const PRIVATE_USE = /[\uE000-\uF8FF]/gu;

function text(value: unknown): string {
  return typeof value === "string"
    ? value.replace(PRIVATE_USE, "").replace(/\s+/gu, " ").trim()
    : typeof value === "number"
      ? String(value)
      : "";
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** A quoted name, with quotes inside escaped. */
function quote(value: string): string {
  return `"${clip(value, NAME_CHARS).replace(/"/gu, '\\"')}"`;
}

/** The registry of references, owned by the session: one per backend node, forever. */
export class RefRegistry {
  private next = 1;
  private readonly byBackend = new Map<number, string>();
  private readonly byRef = new Map<string, RefMeta>();

  refFor(backendNodeId: number, meta: Omit<RefMeta, "backendNodeId">): string {
    let ref = this.byBackend.get(backendNodeId);
    if (ref === undefined) {
      ref = `e${this.next++}`;
      this.byBackend.set(backendNodeId, ref);
    }
    this.byRef.set(ref, { backendNodeId, ...meta });
    return ref;
  }

  lookup(ref: string): RefMeta | undefined {
    return this.byRef.get(ref.trim());
  }

  peek(backendNodeId: number): string | undefined {
    return this.byBackend.get(backendNodeId);
  }

  /** Bind an existing reference to the node that replaced its element. */
  rebind(ref: string, backendNodeId: number): void {
    const meta = this.byRef.get(ref);
    if (meta === undefined) return;
    this.byBackend.set(backendNodeId, ref);
    this.byRef.set(ref, { ...meta, backendNodeId });
  }
}

export interface RefMeta {
  backendNodeId: number;
  role: string;
  name: string;
  /** Position among the nodes with the same role and name, in document order. */
  nth: number;
  /** How many nodes share that role and name. */
  count: number;
}

/** A node kept by the reduction. */
export interface ViewNode {
  role: string;
  name: string;
  states: string[];
  backendNodeId?: number;
  kind: "interactive" | "frame" | "container" | "message" | "text" | "other";
  children: ViewNode[];
  nth: number;
  count: number;
  /** For tables: the number of data rows and the header. */
  rows?: ViewNode[];
  header?: string[];
  /** For tables: the header rows, whose controls (a column filter) are shown under the table line. */
  headerRows?: ViewNode[];
  password?: boolean;
}

export interface PageView {
  root: ViewNode;
  /** The topmost modal dialog, when one is open. */
  modal?: ViewNode;
  /** Every kept node in document order (rows of tables included). */
  all: ViewNode[];
}

function property(node: AxNode, name: string): unknown {
  return node.properties?.find((entry) => entry.name === name)?.value?.value;
}

function roleOf(node: AxNode): string {
  const role = text(node.role?.value);
  return ROLE_ALIASES[role] ?? role;
}

function statesOf(node: AxNode, role: string, password: boolean): string[] {
  const states: string[] = [];
  const editable = role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton";
  const value = text(node.value?.value);
  if (password) {
    states.push("password", value === "" ? "empty" : "filled");
  } else if (editable || role === "slider") {
    if (value !== "") states.push(`value=${quote(clip(value, VALUE_CHARS))}`);
    else if (editable) states.push("empty");
  }
  if (property(node, "disabled") === true) states.push("disabled");
  if (property(node, "readonly") === true) states.push("readonly");
  if (property(node, "required") === true) states.push("required");
  const invalid = property(node, "invalid");
  if (invalid !== undefined && invalid !== false && invalid !== "false") states.push("invalid");
  const checked = property(node, "checked");
  if (checked === true || checked === "true") states.push("checked");
  else if (checked === "mixed") states.push("mixed");
  else if ((checked === false || checked === "false") && (role === "checkbox" || role === "radio" || role === "switch")) {
    states.push("unchecked");
  }
  const pressed = property(node, "pressed");
  if (pressed === true || pressed === "true") states.push("pressed");
  const expanded = property(node, "expanded");
  if (expanded === true) states.push("expanded");
  else if (expanded === false) states.push("collapsed");
  if (property(node, "selected") === true) states.push("selected");
  if (property(node, "focused") === true) states.push("focused");
  if (property(node, "modal") === true) states.push("modal");
  if (role === "heading") {
    const level = property(node, "level");
    if (typeof level === "number") states.push(`h${level}`);
  }
  return states;
}

function kindOf(role: string, name: string, mode: SnapshotMode): ViewNode["kind"] | undefined {
  if (INTERACTIVE.has(role)) return "interactive";
  if (FRAMES.has(role)) return "frame";
  if (MESSAGES.has(role)) return name === "" ? undefined : "message";
  if (NAMED_CONTAINERS.has(role)) return name === "" ? undefined : "container";
  if (role === "row") return "other";
  if (mode === "text" && TEXT.has(role) && name !== "") return "text";
  if (mode === "full" && !SKIP_IN_FULL.has(role) && (name !== "" || role !== "")) return "other";
  return undefined;
}

/**
 * Reduce the accessibility tree (plus the DOM supplement) to the kept nodes.
 * Rows are always kept inside tables so their cells can be summarized.
 */
export function buildPageView(nodes: readonly AxNode[], extras: readonly DomExtra[], mode: SnapshotMode): PageView {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const extraByBackend = new Map(extras.map((extra) => [extra.backendNodeId, extra]));
  const seenBackend = new Set<number>();
  const rootAx = nodes.find((node) => node.parentId === undefined) ?? nodes[0];
  const root: ViewNode = { role: "page", name: "", states: [], kind: "other", children: [], nth: 0, count: 1 };
  const all: ViewNode[] = [];
  const counts = new Map<string, number>();
  const keyOf = (role: string, name: string) => `${role}\u0000${name}`;

  const rowInfo = (row: AxNode): { cells: string[]; header: boolean } => {
    const cells: string[] = [];
    let header = false;
    const walk = (node: AxNode, depth: number) => {
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child === undefined) continue;
        const role = roleOf(child);
        if (role === "columnheader") header = true;
        if (["cell", "gridcell", "columnheader", "rowheader"].includes(role)) cells.push(text(child.name?.value));
        else if (depth < 3) walk(child, depth + 1);
      }
    };
    walk(row, 0);
    return { cells, header };
  };

  // Chromium gives alert/status/log regions no accessible name (ARIA: no name from content); their text lives in the
  // descendants. Without this a toast like role="status" never reaches the model (measured with Edge).
  const descendantText = (node: AxNode, depth = 0): string => {
    if (depth > 6) return "";
    const parts: string[] = [];
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child === undefined) continue;
      // Ignored wrappers (PrimeNG Toast puts two layout divs between role="alert" and the text) are walked through;
      // only their own text is skipped. A hidden subtree is ignored all the way down, so it still gives nothing.
      const own = !child.ignored && roleOf(child) === "StaticText" ? text(child.name?.value) : "";
      parts.push(own || descendantText(child, depth + 1));
    }
    return parts.filter((part) => part !== "").join(" ").slice(0, 200);
  };

  const visit = (axNode: AxNode | undefined, parent: ViewNode, inTable: boolean): void => {
    if (axNode === undefined) return;
    let target = parent;
    if (!axNode.ignored) {
      const extra = axNode.backendDOMNodeId === undefined ? undefined : extraByBackend.get(axNode.backendDOMNodeId);
      let role = roleOf(axNode);
      if (extra?.kind === "file") role = "file";
      let name = text(axNode.name?.value) || (extra?.name ?? "");
      if (name === "" && MESSAGES.has(role)) name = descendantText(axNode);
      const kind = role === "row" && !inTable ? undefined : kindOf(role, name, mode);
      if (kind !== undefined && role !== "RootWebArea") {
        const password = extra?.kind === "password";
        const node: ViewNode = {
          role,
          name,
          states: statesOf(axNode, role, password),
          ...(axNode.backendDOMNodeId === undefined ? {} : { backendNodeId: axNode.backendDOMNodeId }),
          kind,
          children: [],
          nth: 0,
          count: 0,
          ...(password ? { password } : {}),
        };
        if (role === "row") {
          const info = rowInfo(axNode);
          if (info.cells.length > 0 && node.name === "") node.name = info.cells.join(" | ");
          if (info.header) node.header = info.cells;
        }
        if (axNode.backendDOMNodeId !== undefined) seenBackend.add(axNode.backendDOMNodeId);
        parent.children.push(node);
        all.push(node);
        const key = keyOf(role, name);
        node.nth = counts.get(key) ?? 0;
        counts.set(key, node.nth + 1);
        target = node;
      }
    }
    const nowInTable = inTable || TABLES.has(roleOf(axNode));
    for (const id of axNode.childIds ?? []) visit(byId.get(id), target, nowInTable && !LISTS.has(roleOf(axNode)));
  };
  visit(rootAx, root, false);

  // Tables: collect rows, split the header.
  for (const node of all) {
    if (!TABLES.has(node.role)) continue;
    const rows: ViewNode[] = [];
    const collect = (current: ViewNode) => {
      for (const child of current.children) {
        if (child.role === "row") rows.push(child);
        else if (!TABLES.has(child.role)) collect(child);
      }
    };
    collect(node);
    const headers = rows.filter((row) => row.header !== undefined);
    node.header = headers[0]?.header ?? [];
    node.headerRows = headers;
    node.rows = rows.filter((row) => row.header === undefined);
  }

  // Modal: the last dialog in document order that says it is modal.
  const modal = [...all].reverse().find(
    (node) => (node.role === "dialog" || node.role === "alertdialog") && node.states.includes("modal"),
  );

  // The supplement: what the tree missed (hidden file inputs, clickable icons).
  for (const extra of extras) {
    if (seenBackend.has(extra.backendNodeId)) continue;
    if (extra.kind === "password") continue;
    const role = extra.kind === "file" ? "file" : "clickable";
    const node: ViewNode = {
      role,
      name: extra.name,
      states: [
        ...(extra.sort && extra.sort !== "none" ? [`sort=${extra.sort}`] : []),
        ...(extra.disabled ? ["disabled"] : []),
        ...(extra.required ? ["required"] : []),
        ...(extra.multiple ? ["multiple"] : []),
        ...(extra.kind === "file" ? ["hidden"] : []),
      ],
      backendNodeId: extra.backendNodeId,
      kind: "interactive",
      children: [],
      nth: 0,
      count: 0,
    };
    const key = keyOf(role, extra.name);
    node.nth = counts.get(key) ?? 0;
    counts.set(key, node.nth + 1);
    (modal && extra.inModal ? modal : root).children.push(node);
    all.push(node);
  }
  for (const node of all) node.count = counts.get(keyOf(node.role, node.name)) ?? 1;

  return { root, ...(modal ? { modal } : {}), all };
}

export interface RenderOptions {
  mode: SnapshotMode;
  maxChars: number;
  /** Render only the subtree of this node (resolved from a ref by the caller). */
  scope?: ViewNode;
  filter?: string;
  refs: RefRegistry;
  header: { title: string; url: string; snapshot: number };
}

export interface RenderedSnapshot {
  text: string;
  elements: number;
  shown: number;
  truncated: boolean;
}

interface Line {
  depth: number;
  text: string;
  parent: number;
  ref: boolean;
}

function lineFor(node: ViewNode, refs: RefRegistry): { text: string; ref: boolean } {
  const ref =
    node.backendNodeId !== undefined && node.kind !== "message" && node.kind !== "text" && node.role !== "row"
      ? refs.refFor(node.backendNodeId, { role: node.role, name: node.name, nth: node.nth, count: node.count })
      : undefined;
  const parts = [node.role, ...(node.name === "" ? [] : [quote(node.name)])];
  if (ref !== undefined) parts.push(`[${ref}]`);
  if (node.rows !== undefined) {
    parts.push(`${node.rows.length} rows`);
    if (node.header && node.header.length > 0) parts.push(`columns: ${clip(node.header.join(" | "), ROW_CHARS)}`);
  }
  parts.push(...node.states);
  return { text: parts.join(" "), ref: ref !== undefined };
}

function flatten(start: ViewNode, refs: RefRegistry, scoped: boolean): Line[] {
  const lines: Line[] = [];
  const walk = (node: ViewNode, depth: number, parent: number, isScopeRoot: boolean) => {
    const { text: body, ref } = node.role === "row" ? { text: `row ${quote(clip(node.name, ROW_CHARS))}`, ref: false } : lineFor(node, refs);
    lines.push({ depth, text: body, parent, ref });
    const index = lines.length - 1;
    if (node.rows !== undefined) {
      // Controls in header rows (a column filter, a select-all checkbox) would otherwise vanish with the header.
      const controls = (current: ViewNode) => {
        for (const child of current.children) {
          if (child.kind === "text") controls(child);
          else walk(child, depth + 1, index, false);
        }
      };
      for (const headerRow of node.headerRows ?? []) controls(headerRow);
      const showAll = scoped && isScopeRoot;
      const rows = showAll ? node.rows : node.rows.slice(0, TABLE_ROWS_SHOWN);
      for (const row of rows) walk(row, depth + 1, index, false);
      const rest = node.rows.length - rows.length;
      if (rest > 0) {
        const ref = node.backendNodeId === undefined ? undefined : refs.peek(node.backendNodeId);
        lines.push({
          depth: depth + 1,
          text: `… ${rest} more rows${ref ? ` (browser_snapshot scope=${ref})` : ""}`,
          parent: index,
          ref: false,
        });
      }
      // Content outside rows (a paginator, a caption) still shows.
      for (const child of node.children) if (child.role !== "row" && !isRowGroup(child)) walk(child, depth + 1, index, false);
      return;
    }
    const children = node.children;
    const limit = LISTS.has(node.role) && !(scoped && isScopeRoot) ? LIST_ITEMS_SHOWN : children.length;
    for (const child of children.slice(0, limit)) walk(child, depth + 1, index, false);
    if (children.length > limit) {
      const ref = node.backendNodeId === undefined ? undefined : refs.peek(node.backendNodeId);
      lines.push({
        depth: depth + 1,
        text: `… ${children.length - limit} more items${ref ? ` (browser_snapshot scope=${ref})` : ""}`,
        parent: index,
        ref: false,
      });
    }
  };
  if (start.role === "page") {
    for (const child of start.children) walk(child, 0, -1, false);
  } else {
    walk(start, 0, -1, true);
  }
  return lines;
}

function isRowGroup(node: ViewNode): boolean {
  return node.role === "rowgroup";
}

/** Kept nodes under `start` that a line would give a reference to. */
function countElements(start: ViewNode): number {
  let count = 0;
  const walk = (node: ViewNode) => {
    if (node.backendNodeId !== undefined && node.kind !== "message" && node.kind !== "text" && node.role !== "row") count += 1;
    node.children.forEach(walk);
  };
  if (start.role === "page") start.children.forEach(walk);
  else walk(start);
  return count;
}

/** Render a view as the model's text, within `maxChars`. */
export function renderSnapshot(view: PageView, options: RenderOptions): RenderedSnapshot {
  const start = options.scope ?? view.modal ?? view.root;
  const elements = countElements(start);
  let lines = flatten(start, options.refs, options.scope !== undefined);
  const filter = options.filter?.trim().toLowerCase();
  if (filter) {
    const keep = new Set<number>();
    lines.forEach((line, index) => {
      if (!line.text.toLowerCase().includes(filter)) return;
      for (let at = index; at !== -1 && !keep.has(at); at = lines[at]!.parent) keep.add(at);
    });
    lines = lines.filter((_line, index) => keep.has(index));
  }
  const body: string[] = [];
  let used = 0;
  let shown = 0;
  let truncated = false;
  const budget = Math.max(200, options.maxChars - 200);
  for (const line of lines) {
    const rendered = `${"  ".repeat(line.depth)}${line.text}`;
    if (used + rendered.length + 1 > budget) {
      truncated = true;
      break;
    }
    body.push(rendered);
    used += rendered.length + 1;
    if (line.ref) shown += 1;
  }
  const hidden = elements - shown;
  const head =
    `page: ${clip(options.header.title || "(no title)", 80)} | ${options.header.url} | snapshot ${options.header.snapshot} | ` +
    `${elements} elements` +
    (filter ? `, ${shown} shown for filter "${clip(filter, 40)}"` : hidden > 0 ? `, ${hidden} not shown (use scope or filter)` : "");
  const textOut = [
    head,
    ...(view.modal && options.scope === undefined ? ["modal dialog open: the page behind it is inert and not shown"] : []),
    ...(body.length === 0 ? [filter ? `nothing matches "${filter}"` : "(no interactive element on the page)"] : body),
    ...(truncated ? [`… cut at ${options.maxChars} characters: narrow with scope or filter`] : []),
  ].join("\n");
  return { text: textOut, elements, shown, truncated };
}

/** Find the kept node a backend id belongs to. */
export function findByBackend(view: PageView, backendNodeId: number): ViewNode | undefined {
  return view.all.find((node) => node.backendNodeId === backendNodeId);
}

/** Nodes with this role and name, in document order (for re-finding a stale ref). */
export function findByRoleName(view: PageView, role: string, name: string): ViewNode[] {
  return view.all.filter((node) => node.role === role && node.name === name);
}

/** Counts for the result of browser_open. */
export function viewCounts(view: PageView): { headings: number; fields: number; buttons: number; links: number } {
  let headings = 0;
  let fields = 0;
  let buttons = 0;
  let links = 0;
  for (const node of view.all) {
    if (node.role === "heading") headings += 1;
    else if (["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "spinbutton", "slider", "file", "listbox"].includes(node.role)) fields += 1;
    else if (node.role === "button" || node.role === "clickable") buttons += 1;
    else if (node.role === "link") links += 1;
  }
  return { headings, fields, buttons, links };
}

// ---------------------------------------------------------------------------
// What changed after an action.

interface DiffEntry {
  key: string;
  label: string;
  kind: ViewNode["kind"];
  states: string;
  role: string;
  name: string;
  nth: number;
  count: number;
  rows?: number;
}

/** The comparable state of a view: one entry per kept node, rows summarized. */
export function diffState(view: PageView): Map<string, DiffEntry> {
  const entries = new Map<string, DiffEntry>();
  const skip = new Set<ViewNode>();
  for (const node of view.all) {
    if (node.rows !== undefined) {
      for (const row of node.rows.slice(TABLE_ROWS_SHOWN)) {
        const hide = (current: ViewNode) => {
          skip.add(current);
          current.children.forEach(hide);
        };
        hide(row);
      }
    }
  }
  for (const node of view.all) {
    if (skip.has(node) || node.role === "row" || node.kind === "text") continue;
    const key =
      node.backendNodeId !== undefined && node.kind !== "message"
        ? `b${node.backendNodeId}`
        : `${node.role}:${node.name}:${node.nth}`;
    entries.set(key, {
      key,
      label: `${node.role}${node.name === "" ? "" : ` ${quote(node.name)}`}`,
      kind: node.kind,
      role: node.role,
      name: node.name,
      nth: node.nth,
      count: node.count,
      states: node.states.filter((state) => state !== "focused").join(" "),
      ...(node.rows === undefined ? {} : { rows: node.rows.length }),
    });
  }
  return entries;
}

/**
 * The «changed:» line: dialogs and messages first, then state changes, then
 * elements that appeared or went; at most `max` items, then a pointer.
 */
export function describeChanges(
  before: Map<string, DiffEntry>,
  after: Map<string, DiffEntry>,
  refs: RefRegistry,
  max = 8,
): string[] {
  const dialogs: string[] = [];
  const messages: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  // A ref for every element named here, new ones included: the model can act
  // on what appeared without taking a snapshot first.
  const withRef = (entry: DiffEntry) => {
    const backend = entry.key.startsWith("b") ? Number(entry.key.slice(1)) : undefined;
    const ref =
      backend === undefined
        ? undefined
        : refs.refFor(backend, { role: entry.role, name: entry.name, nth: entry.nth, count: entry.count });
    return ref ? `${entry.label} [${ref}]` : entry.label;
  };
  for (const [key, entry] of after) {
    const old = before.get(key);
    if (old === undefined) {
      if (entry.role === "dialog" || entry.role === "alertdialog") dialogs.push(`opened ${withRef(entry)}`);
      else if (entry.kind === "message") messages.push(`appeared ${entry.label}`);
      else added.push(`appeared ${withRef(entry)}`);
      continue;
    }
    if (entry.rows !== undefined && old.rows !== entry.rows) changed.push(`${withRef(entry)}: ${old.rows} → ${entry.rows} rows`);
    if (old.states !== entry.states) {
      changed.push(`${withRef(entry)}: ${old.states === "" ? "(no state)" : old.states} → ${entry.states === "" ? "(no state)" : entry.states}`);
    }
  }
  for (const [key, entry] of before) {
    if (after.has(key)) continue;
    if (entry.role === "dialog" || entry.role === "alertdialog") dialogs.push(`closed ${entry.label}`);
    else if (entry.kind === "message") messages.push(`gone ${entry.label}`);
    else removed.push(`removed ${entry.label}`);
  }
  const all = [...dialogs, ...messages, ...changed, ...added, ...removed];
  if (all.length <= max) return all;
  return [...all.slice(0, max), `and ${all.length - max} more: call browser_snapshot`];
}
