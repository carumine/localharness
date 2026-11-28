/**
 * The artifact line of a publish, read back by every surface: strict about
 * shape, attributed only to artifact_publish, versions grouped by name.
 */

import { describe, expect, it } from "vitest";
import {
  ARTIFACT_PUSH_MAX_BASE64_CHARS,
  ArtifactCollector,
  artifactLabel,
  artifactObservationMessage,
  artifactUrlUnder,
  artifactsFromEvents,
  isArtifactFile,
  parseArtifactObservation,
  parseArtifactPush,
  type PublishedArtifact,
  type TranscriptEvent,
} from "../src/index.js";

const BASE: PublishedArtifact = {
  id: "0123456789ab",
  name: "artifacts-bench",
  title: "Bench GPU",
  kind: "html",
  version: 1,
  file: "2026-11-20/bench-gpu-0123456789ab.html",
  publishedAt: "2026-11-20T10:05:00.000Z",
  sizeBytes: 1234,
  url: "http://127.0.0.1:8087/2026-11-20/bench-gpu-0123456789ab.html",
};

let seq = 0;
function publish(tool: string, artifact: PublishedArtifact, status: "succeeded" | "failed" = "succeeded"): TranscriptEvent[] {
  const callId = `call-${seq}`;
  const timestamp = "2026-11-20T10:05:00.000Z";
  const observations = [
    { timestamp, source: "stdout" as const, message: "published" },
    { timestamp, source: "system" as const, message: artifactObservationMessage(artifact) },
  ];
  return [
    { seq: seq++, timestamp, type: "tool_call_proposed", request: { callId, name: tool, arguments: {} } },
    {
      seq: seq++,
      timestamp,
      type: "tool_call_finished",
      callId,
      outcome:
        status === "succeeded"
          ? { status, observations, changedPaths: [], verification: { status: "success", details: "ok" } }
          : { status, observations, changedPaths: [], error: { code: "X", message: "no" } },
    },
  ];
}

describe("artifact observation", () => {
  it("round-trips exactly what the tool writes", () => {
    expect(parseArtifactObservation(artifactObservationMessage(BASE))).toEqual(BASE);
    const { url: _url, ...withoutUrl } = BASE;
    expect(parseArtifactObservation(artifactObservationMessage(withoutUrl))).toEqual(withoutUrl);
  });

  it("drops every value with another shape instead of repairing it", () => {
    const bad: Array<Partial<Record<keyof PublishedArtifact, unknown>>> = [
      { file: "../../etc/passwd.html" },
      { file: "2026-11-20/../x-0123456789ab.html" },
      { file: "/abs/x-0123456789ab.html" },
      { file: "2026-11-20/bench-gpu-0123456789ab.svg" }, // kind html, extension svg
      { kind: "exe" },
      { version: 0 },
      { version: 1.5 },
      { id: "XYZ" },
      { name: "../x" },
      { publishedAt: "yesterday" },
    ];
    for (const change of bad) {
      expect(parseArtifactObservation(artifactObservationMessage({ ...BASE, ...change } as PublishedArtifact)), JSON.stringify(change)).toBeUndefined();
    }
    expect(parseArtifactObservation("artifact_published {not json")).toBeUndefined();
    expect(parseArtifactObservation("something else")).toBeUndefined();
    // A URL that is not http(s) is dropped, the artifact kept.
    expect(parseArtifactObservation(artifactObservationMessage({ ...BASE, url: "javascript:alert(1)" }))?.url).toBeUndefined();
    expect(isArtifactFile("2026-11-20/a-b-0123456789ab.md")).toBe(true);
    expect(isArtifactFile("2026-11-20/a--b-0123456789ab.md")).toBe(false);
  });
});

describe("ArtifactCollector", () => {
  it("lists the latest version of each name, most recent first", () => {
    const events = [
      ...publish("artifact_publish", BASE),
      ...publish("artifact_publish", {
        ...BASE,
        id: "bbbbbbbbbbbb",
        name: "artifacts-flow",
        title: "Flow",
        kind: "svg",
        file: "2026-11-20/flow-bbbbbbbbbbbb.svg",
        publishedAt: "2026-11-20T10:06:00.000Z",
      }),
      ...publish("artifact_publish", {
        ...BASE,
        id: "cccccccccccc",
        version: 2,
        file: "2026-11-20/bench-gpu-cccccccccccc.html",
        publishedAt: "2026-11-20T10:07:00.000Z",
      }),
    ];
    const list = artifactsFromEvents(events);
    expect(list.map((artifact) => [artifact.name, artifact.version])).toEqual([
      ["artifacts-bench", 2],
      ["artifacts-flow", 1],
    ]);
    const collector = new ArtifactCollector();
    for (const event of events) collector.observe(event);
    expect(collector.versions("artifacts-bench").map((artifact) => artifact.id)).toEqual([
      "0123456789ab",
      "cccccccccccc",
    ]);
    expect(collector.find("bbbbbbbbbbbb")?.title).toBe("Flow");
    expect(collector.size).toBe(2);
    collector.clear();
    expect(collector.latest()).toEqual([]);
  });

  it("ignores other tools, failed outcomes and replays of the same id", () => {
    const collector = new ArtifactCollector();
    const results = [
      ...publish("run_command", BASE),
      ...publish("artifact_publish", BASE, "failed"),
      ...publish("artifact_publish", BASE),
      ...publish("artifact_publish", BASE),
    ].map((event) => collector.observe(event));
    expect(results.filter((result) => result !== undefined)).toHaveLength(1);
    expect(collector.latest()).toHaveLength(1);
  });

  it("labels a version with its kind and time", () => {
    expect(artifactLabel(BASE, "en-GB")).toMatch(/^v1 · html · \d{2}:\d{2}$/);
  });
});

describe("the address of an artifact under a base", () => {
  it("joins without doubling the slash and escapes each segment", () => {
    expect(artifactUrlUnder("http://192.0.2.10:8087", "2026-11-20/bench-gpu-0123456789ab.html")).toBe(
      "http://192.0.2.10:8087/2026-11-20/bench-gpu-0123456789ab.html",
    );
    expect(artifactUrlUnder("https://chat.example.org/a/", "2026-11-20/x.html")).toBe(
      "https://chat.example.org/a/2026-11-20/x.html",
    );
    // A segment can never add a segment: the path is escaped, not concatenated.
    expect(artifactUrlUnder("https://chat.example.org/a", "2026-11-20/a b%2Fc.html")).toBe(
      "https://chat.example.org/a/2026-11-20/a%20b%252Fc.html",
    );
  });
});

describe("a push to an artifact hub", () => {
  // "ciao" in base64, four bytes: the declared size must match the content.
  const CONTENT_B64 = "Y2lhbw==";
  const pushBody = (over: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    origin: "workstation",
    artifact: { ...BASE, sizeBytes: 4 },
    sha256: "a".repeat(64),
    contentBase64: CONTENT_B64,
    ...over,
  });

  it("accepts a body in the shape the client writes", () => {
    const parsed = parseArtifactPush(pushBody());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.push.origin).toBe("workstation");
      expect(parsed.push.artifact.name).toBe(BASE.name);
      expect(parsed.push.contentBase64).toBe(CONTENT_B64);
    }
  });

  it("refuses another schema, a malformed publish, a bad hash and a bad origin", () => {
    for (const body of [
      pushBody({ schemaVersion: 2 }),
      pushBody({ schemaVersion: "1" }),
      pushBody({ artifact: undefined }),
      pushBody({ artifact: { ...BASE, file: "../../etc/passwd.html" } }),
      pushBody({ artifact: { ...BASE, kind: "exe" } }),
      pushBody({ sha256: "nothex" }),
      pushBody({ sha256: "A".repeat(64) }),
      pushBody({ origin: "one/two" }),
      pushBody({ origin: "" }),
    ]) {
      expect(parseArtifactPush(body).ok).toBe(false);
    }
    expect(parseArtifactPush(null).ok).toBe(false);
    expect(parseArtifactPush([]).ok).toBe(false);
  });

  it("refuses content that is not base64 or does not match the declared size", () => {
    expect(parseArtifactPush(pushBody({ contentBase64: "y2$lhb==" })).ok).toBe(false);
    expect(parseArtifactPush(pushBody({ contentBase64: "Y2lhbw" })).ok).toBe(false);
    expect(parseArtifactPush(pushBody({ contentBase64: "aGVsbG8=" })).ok).toBe(false);
    expect(parseArtifactPush(pushBody({ contentBase64: 4 })).ok).toBe(false);
  });

  it("takes a page exactly at the ceiling and refuses one byte more", () => {
    const bytesAtCeiling = (ARTIFACT_PUSH_MAX_BASE64_CHARS * 3) / 4;
    const atCeiling = "A".repeat(ARTIFACT_PUSH_MAX_BASE64_CHARS);
    expect(
      parseArtifactPush(pushBody({ artifact: { ...BASE, sizeBytes: bytesAtCeiling }, contentBase64: atCeiling })).ok,
    ).toBe(true);
    const oneMore = `${atCeiling}AAAA`;
    expect(
      parseArtifactPush(
        pushBody({ artifact: { ...BASE, sizeBytes: bytesAtCeiling + 3 }, contentBase64: oneMore }),
      ),
    ).toMatchObject({ ok: false, code: "PUSH_TOO_LARGE" });
  });

  it("leaves the origin out when the sender named none", () => {
    const parsed = parseArtifactPush(pushBody({ origin: undefined }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect("origin" in parsed.push).toBe(false);
  });
});
