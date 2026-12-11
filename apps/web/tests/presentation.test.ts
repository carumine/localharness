import { describe, expect, it } from "vitest";
import { WEB_HTML, WEB_STYLES } from "../src/page/assets.js";
import { sanitizeDocuments, sanitizeImages } from "../src/host/presentation.js";

describe("web image boundary", () => {
  it("keeps bounded raster data URLs only", () => {
    expect(sanitizeImages([
      "https://example.test/image.png",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png;base64,aGVsbG8=",
    ])).toEqual(["data:image/png;base64,aGVsbG8="]);
  });

  it("caps one message at sixteen images", () => {
    const image = "data:image/jpeg;base64,YQ==";
    expect(sanitizeImages(Array.from({ length: 20 }, () => image))).toHaveLength(16);
  });
});

describe("desktop-capable web chrome", () => {
  it("provides collapsible navigation and private artifact controls", () => {
    expect(WEB_HTML).toContain('id="sidebarToggle"');
    expect(WEB_HTML).toContain('id="sidebarClose"');
    expect(WEB_HTML).toContain('id="sidebarReopen"');
    expect(WEB_HTML).not.toContain('id="chooseWorkspace"');
    expect(WEB_HTML).not.toContain('id="normalChat"');
    expect(WEB_HTML).toContain("Private AI workspace");
    expect(WEB_HTML).toContain('data-ai-interaction="true"');
    expect(WEB_HTML).toContain("Assistant messages marked AI are AI-generated");
    expect(WEB_HTML).toContain("How can I help?");
    expect(WEB_STYLES).toContain("body.sidebar-collapsed");
    expect(WEB_STYLES).toContain(".artifact-links");
  });
});

describe("web document boundary", () => {
  it("accepts only entries shaped like a document", () => {
    expect(sanitizeDocuments([
      "not an object",
      null,
      { name: "no text" },
      { text: "no name" },
      { name: 42, text: "wrong type" },
      { name: "good.md", text: "real content" },
    ])).toEqual([{ name: "good.md", text: "real content" }]);
  });

  it("returns undefined for anything that is not a list", () => {
    expect(sanitizeDocuments(undefined)).toBeUndefined();
    expect(sanitizeDocuments("a document")).toBeUndefined();
    expect(sanitizeDocuments([])).toBeUndefined();
  });

  it("drops a document that carries no readable text", () => {
    expect(sanitizeDocuments([{ name: "blank.txt", text: "   " }])).toBeUndefined();
  });

  it("strips NUL bytes a binary file picked by mistake would bring", () => {
    // Without this, a binary file picked by mistake would arrive as text full of
    // NUL bytes and spend the model's context for nothing.
    const nul = String.fromCharCode(0);
    const cleaned = sanitizeDocuments([{ name: "b.bin", text: `a${nul}b` }]);
    expect(cleaned?.[0]?.text).toBe("ab");
  });

  it("bounds how many documents one message may carry", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      name: `f${index}.txt`,
      text: "body",
    }));
    expect(sanitizeDocuments(many)).toHaveLength(8);
  });
});
