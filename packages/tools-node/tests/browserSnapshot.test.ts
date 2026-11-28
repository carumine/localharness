/**
 * The reduction of the accessibility tree: what is kept, the modal focus,
 * tables and lists, the ceiling, filter and scope, stable references, the
 * password value never emitted, and the «changed» line.
 */

import { describe, expect, it } from "vitest";
import {
  buildPageView,
  describeChanges,
  diffState,
  RefRegistry,
  renderSnapshot,
  type AxNode,
  type DomExtra,
} from "../src/browser/snapshot.js";

let next = 0;
interface Spec {
  role: string;
  name?: string;
  value?: string;
  props?: Record<string, unknown>;
  id?: number;
  ignored?: boolean;
  children?: Spec[];
}
function tree(root: Spec): AxNode[] {
  const nodes: AxNode[] = [];
  const walk = (spec: Spec, parentId?: string): string => {
    const nodeId = `n${next++}`;
    const node: AxNode = {
      nodeId,
      ...(parentId ? { parentId } : {}),
      ...(spec.ignored ? { ignored: true } : {}),
      role: { value: spec.role },
      name: { value: spec.name ?? "" },
      ...(spec.value !== undefined ? { value: { value: spec.value } } : {}),
      properties: Object.entries(spec.props ?? {}).map(([name, value]) => ({ name, value: { value } })),
      ...(spec.id !== undefined ? { backendDOMNodeId: spec.id } : {}),
      childIds: [],
    };
    nodes.push(node);
    node.childIds = (spec.children ?? []).map((child) => walk(child, nodeId));
    return nodeId;
  };
  walk(root);
  return nodes;
}

const header = { title: "Cases", url: "http://localhost:4200/cases", snapshot: 1 };
const render = (nodes: AxNode[], extras: DomExtra[] = [], options: Partial<Parameters<typeof renderSnapshot>[1]> = {}, refs = new RefRegistry()) =>
  renderSnapshot(buildPageView(nodes, extras, options.mode ?? "interactive"), { mode: "interactive", maxChars: 6_000, refs, header, ...options });

const page = (...children: Spec[]): Spec => ({ role: "RootWebArea", name: "Cases", id: 1, children });

describe("snapshot reduction", () => {
  it("keeps interactive elements, frames, named containers and messages; drops the rest", () => {
    const out = render(
      tree(
        page(
          { role: "heading", name: "Cases", id: 2, props: { level: 1 } },
          { role: "generic", id: 3, children: [{ role: "StaticText", name: "decorative" }] },
          { role: "navigation", name: "Main", id: 4, children: [{ role: "link", name: "Home", id: 5 }] },
          { role: "group", id: 6, children: [{ role: "button", name: "New", id: 7, props: { disabled: true } }] },
          { role: "textbox", name: "Search", id: 8, value: "" },
          { role: "alert", name: "Saved" },
          { role: "status", name: "" },
        ),
      ),
    ).text;
    expect(out).toBe(
      [
        "page: Cases | http://localhost:4200/cases | snapshot 1 | 5 elements",
        'heading "Cases" [e1] h1',
        'navigation "Main" [e2]',
        '  link "Home" [e3]',
        'button "New" [e4] disabled',
        'textbox "Search" [e5] empty',
        'alert "Saved"',
      ].join("\n"),
    );
    expect(out).not.toContain("decorative");
  });

  it("shows field states and values; a password value never appears", () => {
    const out = render(
      tree(
        page(
          { role: "textbox", name: "Tax code", id: 2, value: "", props: { required: true, invalid: "true" } },
          { role: "combobox", name: "Type", id: 3, value: "Ordinary", props: { expanded: false } },
          { role: "textbox", name: "Password", id: 4, value: "s3cr3t-value" },
          { role: "checkbox", name: "Agree", id: 5, props: { checked: "true" } },
        ),
      ),
      [{ backendNodeId: 4, kind: "password", name: "Password", inModal: false }],
    ).text;
    expect(out).toContain('textbox "Tax code" [e1] empty required invalid');
    expect(out).toContain('combobox "Type" [e2] value="Ordinary" collapsed');
    expect(out).toContain('textbox "Password" [e3] password filled');
    expect(out).toContain('checkbox "Agree" [e4] checked');
    expect(out).not.toContain("s3cr3t");
  });

  it("shows only the open modal dialog", () => {
    const out = render(
      tree(
        page(
          { role: "button", name: "Behind", id: 2 },
          {
            role: "dialog",
            name: "New case",
            id: 3,
            props: { modal: true },
            children: [
              { role: "textbox", name: "Code", id: 4 },
              { role: "button", name: "Save", id: 5 },
            ],
          },
        ),
      ),
    ).text;
    expect(out).toContain('dialog "New case" [e1] modal');
    expect(out).toContain("modal dialog open");
    expect(out).toContain('  button "Save" [e3]');
    expect(out).not.toContain("Behind");
  });

  it("summarizes a 200-row table, and shows it whole with scope", () => {
    const rows: Spec[] = [
      { role: "row", children: [{ role: "columnheader", name: "Code" }, { role: "columnheader", name: "State" }] },
      ...Array.from({ length: 200 }, (_, i) => ({
        role: "row",
        children: [
          { role: "cell", name: `2026/${String(i).padStart(3, "0")}` },
          { role: "cell", name: "Open", children: [{ role: "button", name: "Open", id: 1000 + i }] },
        ],
      })),
    ];
    const nodes = tree(page({ role: "table", name: "Cases", id: 2, children: rows }));
    const refs = new RefRegistry();
    const out = render(nodes, [], {}, refs);
    expect(out.text).toContain('table "Cases" [e1] 200 rows columns: Code | State');
    expect(out.text).toContain('  row "2026/000 | Open"');
    expect(out.text).toContain("… 195 more rows (browser_snapshot scope=e1)");
    expect(out.text.split("\n").filter((line) => line.includes('row "')).length).toBe(5);
    expect(out.text.length).toBeLessThan(6_000);
    expect(out.text).toMatch(/201 elements, 195 not shown/);

    const view = buildPageView(nodes, [], "interactive");
    const scoped = renderSnapshot(view, { mode: "interactive", maxChars: 20_000, refs, header, scope: view.all[0]! });
    expect(scoped.text.split("\n").filter((line) => line.includes('row "')).length).toBe(200);
    expect(scoped.truncated).toBe(false);
    expect(scoped.text.length).toBeLessThanOrEqual(20_000);
  });

  it("shows thirty list items and points at the rest", () => {
    const out = render(
      tree(page({ role: "listbox", name: "Cities", id: 2, children: Array.from({ length: 40 }, (_, i) => ({ role: "option", name: `City ${i}`, id: 100 + i })) })),
    ).text;
    expect(out).toContain('option "City 29"');
    expect(out).not.toContain('option "City 30"');
    expect(out).toContain("… 10 more items (browser_snapshot scope=e1)");
  });

  it("cuts at max_chars and says how to narrow", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ role: "button", name: `Action number ${i}`, id: 10 + i }));
    const out = render(tree(page(...many)), [], { maxChars: 1_000 });
    expect(out.text.length).toBeLessThanOrEqual(1_000);
    expect(out.truncated).toBe(true);
    expect(out.text).toContain("cut at 1000 characters: narrow with scope or filter");
    expect(out.text).toMatch(/300 elements, \d+ not shown/);
  });

  it("filters lines and keeps their containers", () => {
    const out = render(
      tree(
        page(
          { role: "form", name: "Search", id: 2, children: [{ role: "button", name: "Find", id: 3 }, { role: "button", name: "Reset", id: 4 }] },
          { role: "button", name: "Logout", id: 5 },
        ),
      ),
      [],
      { filter: "reset" },
    ).text;
    expect(out).toContain('form "Search"');
    expect(out).toContain('  button "Reset"');
    expect(out).not.toContain("Find");
    expect(out).not.toContain("Logout");
  });

  it("merges the DOM supplement: hidden file inputs and clickable icons", () => {
    const out = render(tree(page({ role: "button", name: "Choose", id: 2 })), [
      { backendNodeId: 9, kind: "file", name: "Attachment", inModal: false },
      { backendNodeId: 10, kind: "clickable", name: "icon pi-calendar", inModal: false },
      { backendNodeId: 2, kind: "clickable", name: "Choose", inModal: false },
    ]).text;
    expect(out).toContain('file "Attachment" [e2] hidden');
    expect(out).toContain('clickable "icon pi-calendar" [e3]');
    expect(out.match(/Choose/gu)?.length).toBe(1);
  });

  it("keeps a reference per node forever and never reuses one", () => {
    const refs = new RefRegistry();
    const first = render(tree(page({ role: "button", name: "A", id: 2 }, { role: "button", name: "B", id: 3 })), [], {}, refs).text;
    expect(first).toContain('button "B" [e2]');
    const second = render(tree(page({ role: "button", name: "C", id: 4 }, { role: "button", name: "B", id: 3 })), [], {}, refs).text;
    expect(second).toContain('button "C" [e3]');
    expect(second).toContain('button "B" [e2]');
    expect(refs.lookup("e1")).toMatchObject({ backendNodeId: 2, role: "button", name: "A" });
  });
});

describe("describeChanges", () => {
  it("puts dialogs and messages first, then state changes, then the rest, at most eight", () => {
    const refs = new RefRegistry();
    const before = diffState(
      buildPageView(
        tree(
          page(
            { role: "dialog", name: "New case", id: 2, props: { modal: true }, children: [{ role: "button", name: "Save", id: 3 }] },
            { role: "button", name: "Next", id: 4, props: { disabled: true } },
          ),
        ),
        [],
        "interactive",
      ),
    );
    const after = diffState(
      buildPageView(
        tree(
          page(
            { role: "status", name: "Case 2026/014 created" },
            { role: "button", name: "Next", id: 4 },
            ...Array.from({ length: 10 }, (_, i) => ({ role: "link", name: `Row ${i}`, id: 50 + i })),
          ),
        ),
        [],
        "interactive",
      ),
    );
    const changes = describeChanges(before, after, refs);
    expect(changes[0]).toBe('closed dialog "New case"');
    expect(changes[1]).toBe('appeared status "Case 2026/014 created"');
    expect(changes[2]).toBe('button "Next" [e1]: disabled → (no state)');
    expect(changes).toHaveLength(9);
    expect(changes[8]).toMatch(/^and \d+ more: call browser_snapshot$/);
  });

  it("names an alert through ignored wrappers, as PrimeNG Toast nests its text, but not from a hidden subtree", () => {
    const refs = new RefRegistry();
    const toast = (hidden: boolean) =>
      tree(
        page({
          role: "alert",
          id: 7,
          children: [
            {
              role: "none",
              ignored: true,
              children: [
                { role: "generic", ignored: hidden, children: [{ role: "StaticText", name: "Ordine salvato", ignored: hidden }] },
                { role: "generic", ignored: hidden, children: [{ role: "StaticText", name: "Numero ORD-1014", ignored: hidden }] },
              ],
            },
          ],
        }),
      );
    const before = diffState(buildPageView(tree(page()), [], "interactive"));
    expect(describeChanges(before, diffState(buildPageView(toast(false), [], "interactive")), refs)).toEqual([
      'appeared alert "Ordine salvato Numero ORD-1014"',
    ]);
    expect(describeChanges(before, diffState(buildPageView(toast(true), [], "interactive")), refs)).toEqual([]);
  });

  it("shows the controls of a table header row, such as a column filter", () => {
    const rows: Spec[] = [
      { role: "row", children: [{ role: "columnheader", name: "Numero" }, { role: "columnheader", name: "Cliente" }] },
      { role: "row", children: [{ role: "columnheader" }, { role: "columnheader", children: [{ role: "textbox", name: "Filtra cliente", id: 30 }] }] },
      ...Array.from({ length: 20 }, (_, i) => ({ role: "row", children: [{ role: "cell", name: `ORD-${i}` }, { role: "cell", name: "Acme" }] })),
    ];
    const out = render(tree(page({ role: "table", id: 2, children: rows })));
    expect(out.text).toContain("table [e1] 20 rows columns: Numero | Cliente");
    expect(out.text).toContain('  textbox "Filtra cliente" [e2] empty');
    expect(out.text).not.toMatch(/not shown/u);
  });

  it("drops icon-font glyphs from names and shows the sort of a column header", () => {
    const out = render(tree(page({ role: "button", name: "\ue909 Salva ordine", id: 2 })), [
      { backendNodeId: 3, kind: "clickable", name: "Numero", inModal: false, sort: "ascending" },
      { backendNodeId: 4, kind: "clickable", name: "Cliente", inModal: false, sort: "none" },
    ]).text;
    expect(out).toContain('button "Salva ordine" [e1]');
    expect(out).toContain('clickable "Numero" [e2] sort=ascending');
    expect(out).toMatch(/clickable "Cliente" \[e3\]$/mu);
  });

  it("names a status region from its text, as Chromium leaves it unnamed", () => {
    const refs = new RefRegistry();
    const before = diffState(buildPageView(tree(page({ role: "status", id: 7 })), [], "interactive"));
    const after = diffState(
      buildPageView(
        tree(page({ role: "status", id: 7, children: [{ role: "StaticText", name: "Export avviato" }] })),
        [],
        "interactive",
      ),
    );
    expect(describeChanges(before, after, refs)).toEqual(['appeared status "Export avviato"']);
  });
});
