/**
 * The hub's intake: what it writes, what it refuses, and what it forgets.
 *
 * Every case here is a push that a machine holding the push token could send.
 * The store must treat all of it as untrusted: the checks run before any byte
 * lands, and a refusal leaves the folder as it was.
 */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeArtifactPush } from "@localharness/tools-node";
import type { ArtifactPush, PublishedArtifact } from "@localharness/protocol";
import {
  PublishedStore,
  artifactFileId,
  publishedKindOf,
  type PublishedIndex,
} from "../src/host/publishedStore.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.parse("2026-11-24T12:00:00.000Z");

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A publish in the shape `artifact_publish` produces, for a given body. */
function artifactFor(file: string, content: Uint8Array, over: Partial<PublishedArtifact> = {}): PublishedArtifact {
  const id = artifactFileId(file)!;
  return {
    id,
    name: file.slice(file.indexOf("/") + 1, file.lastIndexOf("-")),
    title: "Benchmark map",
    kind: "html",
    version: 1,
    file,
    publishedAt: new Date(BASE_TIME).toISOString(),
    sizeBytes: content.length,
    url: `http://192.0.2.10:8087/${file}`,
    ...over,
  };
}

function pushFor(file: string, content: Uint8Array, over: Partial<PublishedArtifact> = {}): ArtifactPush {
  const artifact = artifactFor(file, content, over);
  return encodeArtifactPush(artifact, content, sha256Hex(content), "workstation");
}

/** A store in its own temp folder, on a clock the test moves. */
async function newStore(
  options: { retentionDays?: number; maxBytes?: number; nowMs?: number } = {},
): Promise<{ store: PublishedStore; directory: string; at: (ms: number) => void }> {
  const directory = await mkdtemp(join(tmpdir(), "published-store-"));
  let clock = options.nowMs ?? BASE_TIME;
  return {
    directory,
    store: new PublishedStore({
      directory,
      retentionDays: options.retentionDays,
      maxBytes: options.maxBytes,
      now: () => new Date(clock),
    }),
    at: (ms: number) => {
      clock = ms;
    },
  };
}

async function readIndexFile(directory: string): Promise<PublishedIndex> {
  return JSON.parse(await readFile(join(directory, "index.json"), "utf8")) as PublishedIndex;
}

const PAGE = Buffer.from("<!doctype html><title>bench</title><p>rows</p>", "utf8");
const OTHER_PAGE = Buffer.from("<!doctype html><title>bench</title><p>other rows</p>", "utf8");

describe("the hub's intake", () => {
  it("stores a well-formed push: bytes on disk, entry in the index", async () => {
    const { store, directory } = await newStore();
    const push = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);

    const result = await store.accept(push);

    expect(result).toMatchObject({ ok: true, duplicate: false });
    if (!result.ok) return;
    expect(result.entry).toMatchObject({
      id: "0123456789ab",
      name: "bench-gpu",
      kind: "html",
      sha256: push.sha256,
      origin: "workstation",
      receivedAt: new Date(BASE_TIME).toISOString(),
    });
    // The local address of the publisher is not this machine's fact.
    expect(result.entry.url).toBeUndefined();
    await expect(readFile(join(directory, push.artifact.file))).resolves.toEqual(PAGE);
    const index = await readIndexFile(directory);
    expect(index.artifacts).toHaveLength(1);
    expect(index.artifacts[0]?.sha256).toBe(push.sha256);
  });

  it("refuses content that does not hash to the declared sha256, and writes nothing", async () => {
    const { store, directory } = await newStore();
    const push = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    // The declared hash of one page, the bytes of another: self-consistent
    // only to a reader that trusts the sender about which page this is.
    const tampered: ArtifactPush = {
      ...push,
      artifact: { ...push.artifact, sizeBytes: OTHER_PAGE.length },
      contentBase64: OTHER_PAGE.toString("base64"),
    };

    const result = await store.accept(tampered);

    expect(result).toMatchObject({ ok: false, code: "PUSH_HASH" });
    await expect(stat(join(directory, push.artifact.file))).rejects.toThrow();
    expect((await store.list()).length).toBe(0);
  });

  it("refuses a declared size that does not match the bytes", async () => {
    const { store } = await newStore();
    const push = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    const lying: ArtifactPush = {
      ...push,
      artifact: { ...push.artifact, sizeBytes: push.artifact.sizeBytes - 1 },
    };

    expect(await store.accept(lying)).toMatchObject({ ok: false, code: "PUSH_SIZE" });
  });

  it("refuses a file that names another artifact's id", async () => {
    const { store, directory } = await newStore();
    const victim = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    expect((await store.accept(victim)).ok).toBe(true);

    // Same id as the victim, path of a page nobody else published: writing it
    // would replace the victim's bytes under a hash the index still trusts.
    const poison: ArtifactPush = {
      ...victim,
      artifact: { ...victim.artifact, file: "2026-11-24/altro-aabbccddeeff.html" },
    };

    expect(await store.accept(poison)).toMatchObject({ ok: false, code: "PUSH_PATH" });
    await expect(readFile(join(directory, victim.artifact.file))).resolves.toEqual(PAGE);
    expect((await store.list()).map((entry) => entry.file)).toEqual([victim.artifact.file]);
  });

  it("answers a retry of the same page with duplicate and leaves the file alone", async () => {
    const { store, directory } = await newStore();
    const push = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    expect((await store.accept(push)).ok).toBe(true);
    const before = await stat(join(directory, push.artifact.file));

    const again = await store.accept(push);

    expect(again).toMatchObject({ ok: true, duplicate: true });
    const after = await stat(join(directory, push.artifact.file));
    expect(after.size).toBe(before.size);
    expect((await store.list()).length).toBe(1);
  });

  it("stores a retry again when the file went missing under it", async () => {
    const { store, directory } = await newStore();
    const push = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    expect((await store.accept(push)).ok).toBe(true);
    await rm(join(directory, push.artifact.file));

    const again = await store.accept(push);

    expect(again).toMatchObject({ ok: true, duplicate: true });
    await expect(readFile(join(directory, push.artifact.file))).resolves.toEqual(PAGE);
  });

  it("refuses the same id with different content and keeps the original", async () => {
    const { store, directory } = await newStore();
    const first = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE);
    expect((await store.accept(first)).ok).toBe(true);

    const conflict = pushFor("2026-11-24/bench-gpu-0123456789ab.html", OTHER_PAGE);
    expect(await store.accept(conflict)).toMatchObject({ ok: false, code: "CONFLICT" });
    await expect(readFile(join(directory, first.artifact.file))).resolves.toEqual(PAGE);
  });

  it("refuses a page that does not fit even after pruning", async () => {
    const { store } = await newStore({ maxBytes: 16 });

    const result = await store.accept(pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE));

    expect(result).toMatchObject({ ok: false, code: "QUOTA" });
    expect((await store.list()).length).toBe(0);
  });

  it("makes room by aging an old page out before it refuses", async () => {
    // One byte under two pages: nothing fits twice until something ages out.
    const maxBytes = PAGE.length * 2 - 1;
    const { store, directory } = await newStore({ maxBytes, retentionDays: 90 });
    const old = pushFor("2026-08-01/bench-gpu-0123456789ab.html", PAGE);
    expect((await store.accept(old)).ok).toBe(true);

    // 91 days later the old copy has aged out, so the new one fits.
    const later = new PublishedStore({
      directory,
      maxBytes,
      retentionDays: 90,
      now: () => new Date(BASE_TIME + 91 * DAY_MS),
    });
    const fresh = pushFor("2026-11-01/bench-gpu-ffffffffffff.html", PAGE);
    const result = await later.accept(fresh);

    expect(result).toMatchObject({ ok: true });
    await expect(stat(join(directory, old.artifact.file))).rejects.toThrow();
    expect((await store.list()).map((entry) => entry.id)).toEqual(["ffffffffffff"]);
  });

  it("evicts the oldest pages until the folder fits again", async () => {
    const { store, directory } = await newStore({ maxBytes: PAGE.length * 2 + 8 });
    const first = pushFor("2026-11-20/bench-a-0123456789ab.html", PAGE);
    const second = pushFor("2026-11-21/bench-b-1122334455ff.html", PAGE);
    const third = pushFor("2026-11-22/bench-c-aabbccddeeff.html", PAGE);
    expect((await store.accept(first)).ok).toBe(true);
    expect((await store.accept(second)).ok).toBe(true);
    expect((await store.accept(third)).ok).toBe(true);

    const kept = await store.list();
    expect(kept.map((entry) => entry.id)).toEqual(["aabbccddeeff", "1122334455ff"]);
    await expect(stat(join(directory, first.artifact.file))).rejects.toThrow();
    await expect(readFile(join(directory, third.artifact.file))).resolves.toEqual(PAGE);
  });

  it("prunes by the hub's own clock, not by the date the publisher declared", async () => {
    const { store, directory, at } = await newStore({ retentionDays: 90 });
    // A page dated 2030 would never age out if retention read its publishedAt.
    const future = pushFor("2030-01-01/bench-gpu-0123456789ab.html", PAGE, {
      publishedAt: new Date(Date.parse("2030-01-01T00:00:00.000Z")).toISOString(),
    });
    expect((await store.accept(future)).ok).toBe(true);

    at(BASE_TIME + 91 * DAY_MS);
    const report = await store.prune();

    expect(report.removed.map((entry) => entry.id)).toEqual(["0123456789ab"]);
    expect(report.freedBytes).toBe(PAGE.length);
    await expect(stat(join(directory, future.artifact.file))).rejects.toThrow();
    expect((await store.list()).length).toBe(0);
  });

  it("keeps both publishes when two arrive in the same tick", async () => {
    const { store } = await newStore();
    const a = pushFor("2026-11-24/bench-a-0123456789ab.html", PAGE);
    const b = pushFor("2026-11-24/bench-b-1122334455ff.html", OTHER_PAGE);

    const results = await Promise.all([store.accept(a), store.accept(b)]);

    expect(results.every((result) => result.ok)).toBe(true);
    expect((await store.list()).length).toBe(2);
  });

  it("starts from an empty hub when the index cannot be read", async () => {
    const { store, directory } = await newStore();
    await writeFile(join(directory, "index.json"), "{ not json", "utf8");

    const result = await store.accept(pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE));

    expect(result).toMatchObject({ ok: true });
    expect((await store.list()).length).toBe(1);
  });

  it("drops an index entry that is not a page this store could have written", async () => {
    const { store } = await newStore();
    await store.writeIndex({
      schemaVersion: 1,
      artifacts: [
        { id: "0123456789ab" } as never,
        {
          id: "ffffffffffff",
          name: "bench",
          title: "t",
          kind: "html",
          version: 1,
          file: "2026-11-24/bench-ffffffffffff.html",
          publishedAt: "2026-11-24T00:00:00.000Z",
          receivedAt: "2026-11-24T00:00:00.000Z",
          sizeBytes: 1,
          sha256: "0".repeat(64),
        },
      ],
    });

    expect((await store.list()).map((entry) => entry.id)).toEqual(["ffffffffffff"]);
  });
});

describe("the hub's read side", () => {
  it("refuses a request path that leaves the folder, lexically and through a symlink", async () => {
    const { store, directory } = await newStore();
    const outside = join(dirname(directory), "outside-secret.html");
    await writeFile(outside, "segreto", "utf8");
    await symlink(outside, join(directory, "link.html")).catch(() => undefined);

    await expect(store.resolveForServing("/../outside-secret.html")).rejects.toThrow();
    await expect(store.resolveForServing("/link.html")).rejects.toThrow();
  });

  it("finds the newest version of a name for the stable link", async () => {
    const { store } = await newStore();
    const v1 = pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE, { version: 1 });
    const v3 = pushFor("2026-11-24/bench-gpu-1122334455ff.html", OTHER_PAGE, { version: 3 });
    expect((await store.accept(v1)).ok).toBe(true);
    expect((await store.accept(v3)).ok).toBe(true);

    const newest = await store.newestByName("bench-gpu");

    expect(newest?.id).toBe("1122334455ff");
    expect(await store.newestByName("inesistente")).toBeUndefined();
  });

  it("knows a page's kind by its extension", () => {
    expect(publishedKindOf("2026-11-24/a-0123456789ab.html")).toBe("html");
    expect(publishedKindOf("2026-11-24/a-0123456789ab.svg")).toBe("svg");
    expect(publishedKindOf("2026-11-24/a-0123456789ab.md")).toBe("markdown");
    expect(publishedKindOf("index.json")).toBeUndefined();
  });

  it("reads the id a file name carries", () => {
    expect(artifactFileId("2026-11-24/bench-gpu-0123456789ab.html")).toBe("0123456789ab");
    expect(artifactFileId("index.json")).toBeUndefined();
  });

  it("leaves no temp files behind after a store", async () => {
    const { store, directory } = await newStore();
    expect((await store.accept(pushFor("2026-11-24/bench-gpu-0123456789ab.html", PAGE))).ok).toBe(true);

    const day = await readdir(join(directory, "2026-11-24"));
    expect(day).toEqual(["bench-gpu-0123456789ab.html"]);
  });
});
