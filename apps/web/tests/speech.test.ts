/**
 * The voice out, tested where it can be tested without speakers: what an answer
 * becomes before it is spoken, what the host accepts back from the synthesiser,
 * the request it sends, and the promises the page makes about when it talks.
 *
 * The request shape asserted here is Piper's HTTP server as documented, not as
 * measured: `synthesize` says so, and these tests pin the shape so that the day
 * it is measured, the difference shows up as a failing assertion rather than as
 * a voice that silently never speaks.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { WEB_STYLES } from "../src/page/assets.js";
import {
  MAX_TTS_AUDIO_BYTES,
  speakableText,
  synthesize,
  wavFromTts,
} from "../src/voice/speech.js";


/** The shortest thing that is genuinely a WAV: a canonical 44-byte header. */
function wavHeader(dataBytes = 0): Buffer {
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVEfmt ", 8, "ascii");
  return buffer;
}

const service = { apiBase: "http://127.0.0.1:8101", timeoutMs: 1_000, maxChars: 1_500 };

describe("what an answer becomes before it is spoken", () => {
  it("leaves plain prose alone", () => {
    expect(speakableText("Déjà vu: the build passed.", 1_500)).toBe("Déjà vu: the build passed.");
  });

  it("replaces a fenced block with a statement that there is one", () => {
    const spoken = speakableText("Here is the fix:\n\n```ts\nconst a = 1 * 2;\n```\n\nDone.", 1_500);
    expect(spoken).toContain("code block");
    expect(spoken).not.toContain("const");
    expect(spoken).toContain("Done.");
  });

  it("says only that there is code, and nothing at all for an answer with no words", () => {
    expect(speakableText("```\nls -la\n```", 1_500)).toBe(
      "(there is a code block in the chat)",
    );
    expect(speakableText("   \n\n  ", 1_500)).toBeUndefined();
    expect(speakableText("🎉", 1_500)).toBeUndefined();
  });

  it("recognises a table by its separator row, not by its pipes", () => {
    const table = "Before.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nAfter.";
    const spoken = speakableText(table, 1_500)!;
    expect(spoken).toContain("table");
    expect(spoken).not.toMatch(/\|/);
    expect(spoken).toContain("After.");
    expect(speakableText("use cat file | grep x", 1_500)).toBe("use cat file | grep x");
  });

  it("keeps a link's words and drops its address", () => {
    expect(speakableText("See [the guide](https://example.com/x).", 1_500)).toBe(
      "See the guide.",
    );
    expect(speakableText("Go to https://example.com/x now", 1_500)).toBe("Go to a link now");
  });

  it("removes markup but keeps identifiers whole", () => {
    const spoken = speakableText("## Title\n\n- **one** and *two*\n- `snake_case` stays", 1_500)!;
    expect(spoken).not.toMatch(/[#*`]/);
    expect(spoken).toContain("one and two");
    expect(spoken).toContain("snake_case");
  });

  it("ends a paragraph with a full stop, even with spaces before the break", () => {
    expect(speakableText("First paragraph   \n\nSecond", 1_500)).toBe("First paragraph. Second");
  });

  it("drops emoji instead of letting the synthesiser name them", () => {
    expect(speakableText("Done ✅ all 👍🏽 ok", 1_500)).toBe("Done all ok");
  });

  it("cuts on a sentence boundary, within the ceiling, and says so", () => {
    const long = "First sentence here. ".repeat(200);
    const spoken = speakableText(long, 200)!;
    expect(spoken.length).toBeLessThanOrEqual(200);
    expect(spoken.endsWith("The rest is in the chat.")).toBe(true);
    expect(spoken.replace(" The rest is in the chat.", "")).toMatch(/here\.$/);
  });

  it("falls back to a word boundary when there is no sentence to cut on", () => {
    const spoken = speakableText("word ".repeat(100), 120)!;
    expect(spoken.length).toBeLessThanOrEqual(120);
    expect(spoken).toMatch(/word The rest is in the chat\.$/);
  });
});

describe("what the host accepts back from the synthesiser", () => {
  it("accepts a WAV and hands back bytes it owns", () => {
    const source = new Uint8Array(wavHeader(16));
    const result = wavFromTts(source);
    expect("audio" in result && result.audio.length).toBe(60);
    source[0] = 0;
    expect("audio" in result && result.audio.toString("ascii", 0, 4)).toBe("RIFF");
  });

  it("refuses an error page, a JSON envelope or a partial write", () => {
    expect(wavFromTts(new Uint8Array(Buffer.from("<html>502</html>".padEnd(64))))).toEqual({
      error: "the speech service did not answer with a WAV",
    });
    expect("error" in wavFromTts(new Uint8Array(wavHeader().subarray(0, 43)))).toBe(true);
  });

  it("refuses more audio than any answer is worth", () => {
    const oversized = { byteLength: MAX_TTS_AUDIO_BYTES + 1 } as Uint8Array;
    expect(wavFromTts(oversized)).toEqual({
      error: "the speech service answered with too much audio",
    });
  });
});

describe("the synthesis request", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(response: Response) {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("posts the text as JSON and returns the WAV", async () => {
    const fetchMock = stubFetch(
      new Response(wavHeader(8), { headers: { "content-type": "audio/wav" } }),
    );
    const audio = await synthesize(service, "Hello.");
    expect(audio.length).toBe(52);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8101/");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ text: "Hello." });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("names the voice in the query, where an unknown parameter is harmless", async () => {
    const fetchMock = stubFetch(
      new Response(wavHeader(), { headers: { "content-type": "audio/wav" } }),
    );
    await synthesize({ ...service, voice: "en_US-lessac-medium" }, "Hello.");
    expect(fetchMock.mock.calls[0]![0]).toBe("http://127.0.0.1:8101/?voice=en_US-lessac-medium");
  });

  it("reports a failing service by its status", async () => {
    stubFetch(new Response("boom", { status: 500 }));
    await expect(synthesize(service, "Hello.")).rejects.toThrow("answered 500");
  });

  it("refuses an answer that is not audio before reading it", async () => {
    stubFetch(new Response("{}", { headers: { "content-type": "application/json" } }));
    await expect(synthesize(service, "Hello.")).rejects.toThrow("not audio");
  });

  it("refuses audio that is not a WAV", async () => {
    stubFetch(new Response("ID3xxxxxxxxx".padEnd(64), { headers: { "content-type": "audio/mpeg" } }));
    await expect(synthesize(service, "Hello.")).rejects.toThrow("WAV");
  });
});

describe("the voice in the page", () => {





  it("keeps the speaking state visible without animation", () => {
    expect(WEB_STYLES).toContain(".speak-button.speaking");
    expect(WEB_STYLES).toMatch(/prefers-reduced-motion[\s\S]*\.speak-button\.speaking \{ animation: none; \}/);
  });
});
