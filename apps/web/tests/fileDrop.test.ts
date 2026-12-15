import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WEB_HTML, WEB_STYLES } from "../src/page/assets.js";

const i18nSource = readFileSync(new URL("../src/page/i18n.ts", import.meta.url), "utf8");

describe("file drag-and-drop", () => {
  it("provides an accessible visual drop target", () => {
    expect(WEB_HTML).toContain('id="dropHint"');
    expect(WEB_HTML).toContain("Drop images or documents to attach");
    expect(WEB_STYLES).toContain(".drop-hint[hidden]");
  });

});

describe("document attachments", () => {


  it("words a refused image as the model and the fix", () => {
    // The refusal itself, after a fresh probe, is exercised in
    // tests/page/attachments.test.ts; this pins what it says.
    expect(i18nSource).toContain("cannot see images. Start a model with vision");
  });

  it("accepts documents in the picker, not only images", () => {
    expect(WEB_HTML).toContain("text/*");
    expect(WEB_HTML).toContain(".md");
    expect(WEB_HTML).toContain(".csv");
  });

  it("refuses container formats it cannot decode as text", () => {
    // PDF and Office files are containers: reading them as UTF-8 would attach
    // mojibake with the air of having worked.
    expect(WEB_HTML).not.toContain(".pdf");
    expect(WEB_HTML).not.toContain(".docx");
    expect(i18nSource).toContain("only images and text documents can be attached.");
  });


  it("shows a document as a named chip that cannot stretch the composer", () => {
    expect(WEB_STYLES).toContain(".attachment-doc-name");
    expect(WEB_STYLES).toMatch(/\.attachment-doc-name \{[^}]*text-overflow: ellipsis;/);
  });
});
