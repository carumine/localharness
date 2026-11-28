import { describe, expect, it } from "vitest";
import { speakableLocale, speakableText, speechChunks } from "../src/voice/speakable.js";
import { speakableText as fromSpeechModule } from "../src/voice/speech.js";

/**
 * The rule for what a voice may say is shared by the host's synthesiser route
 * and the page's on-device voice. These cases cover what the shared module adds
 * to the host-side tests in `speech.test.ts`.
 */
describe("speakable text in the voice's language", () => {
  it("is the same function on both sides", () => {
    expect(fromSpeechModule).toBe(speakableText);
  });

  it("announces code and tables in Italian for an Italian voice", () => {
    const spoken = speakableText("Ecco:\n\n```js\nx()\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |", 500, "it");
    expect(spoken).toContain("c'è un blocco di codice nella chat");
    expect(spoken).toContain("c'è una tabella nella chat");
    expect(spoken).not.toContain("there is");
  });

  it("apologises for a cut in the voice's language", () => {
    const spoken = speakableText(`${"Una frase piuttosto lunga. ".repeat(20)}`, 120, "it")!;
    expect(spoken.endsWith("Il resto è nella chat.")).toBe(true);
    expect(spoken.length).toBeLessThanOrEqual(120);
  });

  it("drops display math and task-list boxes, which are not words", () => {
    const spoken = speakableText("Formula:\n\n$$\nE = mc^2\n$$\n\n- [x] fatto\n- [ ] da fare", 500, "it")!;
    expect(spoken).not.toContain("mc^2");
    expect(spoken).not.toContain("[x]");
    expect(spoken).toContain("fatto");
  });

  it("does not let a price or a stray bracket swallow the answer", () => {
    expect(speakableText("Costa $$ tanto, ma vale.", 500, "it")).toBe("Costa $$ tanto, ma vale.");
    expect(speakableText("Usa \\[opzionale] con cura.", 500, "it")).toContain("con cura");
  });

  it("understands only the languages it has words for", () => {
    expect(speakableLocale("it")).toBe("it");
    expect(speakableLocale("de")).toBe("en");
    expect(speakableLocale(undefined)).toBe("en");
  });
});

describe("sentence queue for on-device voices", () => {
  it("keeps every word, in order, in chunks no longer than the limit", () => {
    const text = `Prima frase. Seconda frase più lunga! Terza? ${"parola ".repeat(80)}fine.`;
    const chunks = speechChunks(text, 120);
    expect(chunks.join(" ").replace(/\s+/g, " ").trim()).toBe(text.replace(/\s+/g, " ").trim());
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(120);
    // No word is cut in half.
    for (const chunk of chunks) expect(chunk.startsWith("arola")).toBe(false);
  });

  it("groups short sentences instead of queueing each one", () => {
    expect(speechChunks("Sì. No. Forse.", 220)).toEqual(["Sì. No. Forse."]);
  });
});
