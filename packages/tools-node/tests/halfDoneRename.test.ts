import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffChange } from "./support/diffPlan.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-halfrename-"));
}

/** Two methods, one taking `id` and one taking `orderId`: the regression shape. */
const JAVA = [
  "class D {",
  "    private final Service service;",
  "",
  "    public void del(Integer id) {",
  "        service.findById(id.longValue());",
  "        service.archiveRecord(Long.valueOf(id));",
  "    }",
  "",
  "    public void get(Integer orderId, Integer itemId) {",
  "        service.findFirst(itemId.longValue(), orderId.longValue());",
  "    }",
  "}",
  "",
].join("\n");

describe("a rename left half-done", () => {
  it("reports a body that uses another method's parameter", async () => {
    const root = await workspace();
    await writeFile(join(root, "D.java"), JAVA, "utf8");

    // Changes the body but leaves the signature behind.
    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void del(Integer id) {
-        service.findById(id.longValue());
-        service.archiveRecord(Long.valueOf(id));
+        service.findById(orderId.longValue());
+        service.archiveRecord(Long.valueOf(orderId));
     }`,
    });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]?.message ?? "";
    expect(message).toContain("del uses orderId");
    expect(message).toContain("will not compile");
    // Advisory, never blocking: only the author knows whether the signature is
    // about to change too. As "blocking" it held a finished, correct turn until
    // the timeout (a benchmark task; 20 cases across the benchmark runs).
    const warning = (raw.warnings ?? []).find((w) => w.kind === "half_done_rename");
    expect(warning?.severity).toBe("advisory");
  });

  it("stays quiet when the signature is changed along with the body", async () => {
    const root = await workspace();
    await writeFile(join(root, "D.java"), JAVA, "utf8");

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
-    public void del(Integer id) {
-        service.findById(id.longValue());
-        service.archiveRecord(Long.valueOf(id));
+    public void del(Integer orderId) {
+        service.findById(orderId.longValue());
+        service.archiveRecord(Long.valueOf(orderId));
     }`,
    });

    expect(raw.error).toBeUndefined();
    // The correct edit must produce no warning at all.
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("stays quiet about a name the body declares as a local", async () => {
    const root = await workspace();
    await writeFile(join(root, "D.java"), JAVA, "utf8");

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void del(Integer id) {
+        Integer orderId = id;
         service.findById(id.longValue());`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("stays quiet about a class field another method takes as a parameter", async () => {
    const root = await workspace();
    // `tenantId` is a field, and it is also the parameter of another method:
    // using it in a third method compiles perfectly well. Without the fields
    // the rule saw only "a name that is a parameter elsewhere" and flagged
    // correct code.
    await writeFile(
      join(root, "T.java"),
      [
        "class T {",
        "    private final Long tenantId;",
        "    private final Service service;",
        "",
        "    public void adopt(Long tenantId) {",
        "        service.attach(tenantId);",
        "    }",
        "",
        "    public void purge(Integer id) {",
        "        service.deleteById(id.longValue());",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: T.java
@@
     public void purge(Integer id) {
-        service.deleteById(id.longValue());
+        service.deleteById(id.longValue(), tenantId);
     }`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("does not fail a patch on a file with no grammar", async () => {
    const root = await workspace();
    await writeFile(join(root, "note.txt"), "first\nsecond\n", "utf8");

    const raw = await diffChange(root).execute({
      patch: `*** Update File: note.txt
@@
-second
+third`,
    });

    // A warning must NEVER be able to fail the patch that carries it.
    expect(raw.error).toBeUndefined();
  });

  // A false positive seen in the field: the fix to the Web HTTP
  // statuses was withdrawn because this detector read it as a half-done
  // rename. The starting file is the real shape: a method taking `status` as a
  // parameter, and other methods around it.
  const TS = [
    "class Session {",
    "  private busy = false;",
    "",
    "  json(response: Res, status: number, value: unknown): void {",
    "    response.writeHead(status, value);",
    "  }",
    "",
    "  handle(request: Req, response: Res): void {",
    "    this.json(response, 404, { error: 'not found' });",
    "  }",
    "}",
    "",
  ].join("\n");

  it("stays quiet about a new declaration carrying a name already used in the file", async () => {
    const root = await workspace();
    await writeFile(join(root, "s.ts"), TS, "utf8");

    // A NEW method: it has no previous version to be halfway from. And its
    // `error` parameter must not make `handle` suspicious, which this patch
    // did not touch.
    const raw = await diffChange(root).execute({
      patch: `*** Update File: s.ts
@@
   handle(request: Req, response: Res): void {
     this.json(response, 404, { error: 'not found' });
   }
+
+  fail(error: HttpError): void {
+    this.json(this.res, error.status, { error: error.message });
+  }
 }`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("stays quiet about a name that appears as an object key", async () => {
    const root = await workspace();
    await writeFile(join(root, "s.ts"), TS, "utf8");

    // `status` here is a key, not a read: it does not resolve in the scope.
    const raw = await diffChange(root).execute({
      patch: `*** Update File: s.ts
@@
   handle(request: Req, response: Res): void {
-    this.json(response, 404, { error: 'not found' });
+    const code = 404;
+    this.json(response, code, { status: code, error: 'not found' });
   }`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("stays quiet about a body the patch did not touch", async () => {
    const root = await workspace();
    await writeFile(join(root, "D.java"), JAVA, "utf8");

    // The patch adds a method declaring `id` as a parameter. The body of
    // `get`, never touched, must not become suspicious because of it.
    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void get(Integer orderId, Integer itemId) {
         service.findFirst(itemId.longValue(), orderId.longValue());
     }
+
+    public void touch(Integer itemId) {
+        service.touch(itemId.longValue());
+    }
 }`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });

  it("does not repeat a problem that was already there before the patch", async () => {
    const root = await workspace();
    // The file starts out inconsistent: the patch touches a different method.
    await writeFile(
      join(root, "D.java"),
      JAVA.replace("service.findById(id.longValue());", "service.findById(orderId.longValue());"),
      "utf8",
    );

    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void get(Integer orderId, Integer itemId) {
-        service.findFirst(itemId.longValue(), orderId.longValue());
+        service.findFirst(orderId.longValue(), itemId.longValue());
     }`,
    });

    expect(raw.error).toBeUndefined();
    // The pre-existing problem is not this patch's doing: do not charge it.
    expect(raw.observations[0]?.message ?? "").not.toContain("will not compile");
  });
});
