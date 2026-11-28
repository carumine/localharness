import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WEB_HTML } from "../src/page/assets.js";
import { pickLocale, STRINGS, translate } from "../src/page/i18n.js";

/** Every page module's source, wherever the page keeps it. */
const pageDir = new URL("../src/page/", import.meta.url);
const clientSource = (readdirSync(pageDir, { recursive: true }) as string[])
  .filter((name) => name.endsWith(".ts"))
  .map((name) => readFileSync(new URL(name.replaceAll("\\", "/"), pageDir), "utf8"))
  .join("\n");

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();

describe("the page's two languages", () => {
  it("have the same keys, and no empty string in either", () => {
    const english = Object.keys(STRINGS.en).sort();
    expect(Object.keys(STRINGS.it).sort()).toEqual(english);
    for (const locale of ["en", "it"] as const) {
      for (const [key, value] of Object.entries(STRINGS[locale])) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
      }
    }
  });

  it("fill the same placeholders, so a translation cannot drop a value", () => {
    for (const key of Object.keys(STRINGS.en) as Array<keyof typeof STRINGS.en>) {
      expect(placeholders(STRINGS.it[key]), key).toEqual(placeholders(STRINGS.en[key]));
    }
  });

  it("cover every key the markup and the client ask for", () => {
    const fromMarkup = [...WEB_HTML.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="(\w+)"/g)].map((match) => match[1]!);
    const fromClient = [...clientSource.matchAll(/\bt\("(\w+)"/g)].map((match) => match[1]!);
    expect(fromMarkup.length).toBeGreaterThan(20);
    expect(fromClient.length).toBeGreaterThan(50);
    for (const key of [...fromMarkup, ...fromClient]) {
      expect(STRINGS.en, key).toHaveProperty(key);
    }
  });
});

describe("choosing and filling", () => {
  it("serves the first preferred language it has", () => {
    expect(pickLocale(["it-IT", "en"])).toBe("it");
    expect(pickLocale(["de-DE", "it", "en"])).toBe("it");
    expect(pickLocale(["en_GB"])).toBe("en");
    expect(pickLocale(["fr", "de"])).toBe("en");
    expect(pickLocale([])).toBe("en");
  });

  it("fills named placeholders and leaves unknown ones visible", () => {
    expect(translate("it", "chatResumed", { title: "Prova" })).toBe("Chat «Prova» riaperta");
    expect(translate("en", "chatResumed")).toBe("Chat “{title}” resumed");
    expect(translate("en", "imageLimit", { count: 4 })).toBe("At most 4 images per message.");
  });
});

describe("one word per concept", () => {
  it("names the permission modes Profile, Ask, Allow and Deny, and the report a support report", () => {
    for (const [key, word] of [["permProfile", "Profile"], ["permAsk", "Ask"], ["permAllow", "Allow"], ["permDeny", "Deny"]] as const) {
      expect(STRINGS.en[key].startsWith(`${word}:`), key).toBe(true);
    }
    for (const retired of ["Read-only session", "Support diagnostics", "Record a voice note", "Always ask"]) {
      expect(WEB_HTML, retired).not.toContain(retired);
      expect(Object.values(STRINGS.en), retired).not.toContain(retired);
    }
  });
});

describe("the composer", () => {
  it("says how to reach the commands, in both languages", () => {
    for (const locale of ["en", "it"] as const) {
      for (const key of ["promptPlaceholderChat", "promptPlaceholderWorkspace", "composerHint", "composerHintCtrl"] as const) {
        expect(STRINGS[locale][key], `${locale}.${key}`).toContain("/help");
      }
    }
  });
});
