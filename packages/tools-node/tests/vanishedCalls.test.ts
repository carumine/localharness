import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffChange } from "./support/diffPlan.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-vanished-"));
}

describe("calls a patch removed", () => {
  // A measured failure in miniature: asked to fix a key, the model replaced a
  // reversible archive with a physical delete. Same shape, opposite
  // semantics, and nothing in the loop said a call had disappeared.
  it("reports the last call to a name the file no longer makes", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "D.java"),
      "class D {\n    void del(Integer id) {\n        service.archiveRecord(id.longValue());\n    }\n}\n",
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
-        service.archiveRecord(id.longValue());
+        repository.deleteByKeys(id, id);`,
    });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]?.message ?? "";
    expect(message).toContain("no longer calls");
    expect(message).toContain("archiveRecord");
    // A report, never a block: the file is written either way.
    expect(await readFile(join(root, "D.java"), "utf8")).toContain("deleteByKeys");
  });

  it("says nothing when the call survives with different arguments", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "D.java"),
      "class D {\n    void del(Integer id) {\n        service.archiveRecord(id.longValue());\n    }\n}\n",
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
-        service.archiveRecord(id.longValue());
+        service.archiveRecord(orderId.longValue());`,
    });

    expect(raw.error).toBeUndefined();
    // This is exactly the edit the task wanted: nothing to warn about.
    expect(raw.observations[0]?.message ?? "").not.toContain("no longer calls");
  });

  it("stays quiet when another call to the same name remains", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "D.java"),
      "class D {\n    void a() {\n        service.save(x);\n    }\n    void b() {\n        service.save(y);\n    }\n}\n",
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     void a() {
-        service.save(x);
+        service.store(x);
     }`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no longer calls");
  });

  it("does not mistake control flow for a call", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "d.ts"),
      "export function run(v: number) {\n  if (v > 0) {\n    return 1;\n  }\n  return 0;\n}\n",
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: d.ts
@@
-  if (v > 0) {
-    return 1;
-  }
+  while (v > 0) {
+    return 1;
+  }`,
    });

    expect(raw.error).toBeUndefined();
    // "if" disappeared, but it is a keyword and not a call.
    expect(raw.observations[0]?.message ?? "").not.toContain("no longer calls");
  });

  // The only false positives over 169 replayed patches came from prose shaped
  // like a call inside a javadoc line.
  it("does not read prose in comments and strings as calls", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "S.java"),
      [
        "/** Inventory Total (net available) for the module. */",
        "class S {",
        '    private static final String LABEL = "totale (netto)";',
        "    void run() {",
        "        // update the balance (remainder)",
        "        service.compute();",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: S.java
@@
-/** Inventory Total (net available) for the module. */
+/** Inventory state for the module. */`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no longer calls");
  });

  it("keeps quiet on a wholesale rewrite, where the list would be noise", async () => {
    const root = await workspace();
    const before = Array.from({ length: 20 }, (_, i) => `  fn${i}(${i});`).join("\n");
    await writeFile(join(root, "many.ts"), `export function run() {\n${before}\n}\n`, "utf8");

    const raw = await diffChange(root).execute({
      patch: `*** Update File: many.ts
@@
${before
  .split("\n")
  .map((line) => `-${line}`)
  .join("\n")}
+  replacement();`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no longer calls");
  });
});
