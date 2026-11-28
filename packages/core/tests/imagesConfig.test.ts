/**
 * The `images:` section decides whether any surface has an image mode, so it
 * is tested for what it REFUSES, like the two service sections before it. The
 * case that is not style: an absent section must mean no image mode rather
 * than a default endpoint, because what would travel there is a photograph.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../src/config.js";

const images = (body: Record<string, unknown>) => validateConfig({ images: body }).images;

describe("images section", () => {
  it("is absent by default: no section, no image mode", () => {
    expect(validateConfig({}).images).toBeUndefined();
  });

  it("defaults the budget around a given endpoint", () => {
    expect(images({ apiBase: "http://127.0.0.1:8085" })).toEqual({
      apiBase: "http://127.0.0.1:8085",
      timeoutMs: 180_000,
    });
  });

  it("refuses a section with no endpoint instead of picking a service", () => {
    expect(() => images({})).toThrow(/will not pick an image service/);
    expect(() => images({ timeoutMs: 60_000 })).toThrow(/apiBase/);
  });

  it("refuses an endpoint that is not http", () => {
    expect(() => images({ apiBase: "ws://127.0.0.1:8085" })).toThrow(/http or https/);
    expect(() => images({ apiBase: "not a url" })).toThrow(/valid URL/);
  });

  it("drops the trailing slash so a path can be appended", () => {
    expect(images({ apiBase: "http://127.0.0.1:8085/" })?.apiBase).toBe("http://127.0.0.1:8085");
  });

  it("bounds the budget: a second could only ever time out", () => {
    expect(images({ apiBase: "http://x.test", timeoutMs: 60_000 })?.timeoutMs).toBe(60_000);
    expect(() => images({ apiBase: "http://x.test", timeoutMs: 1_000 })).toThrow(ConfigError);
    expect(() => images({ apiBase: "http://x.test", timeoutMs: 3_600_000 })).toThrow(ConfigError);
  });

  it("refuses a key it does not know, so a typo is not a silent default", () => {
    expect(() => images({ apiBase: "http://x.test", steps: 4 })).toThrow(ConfigError);
  });

  it("is not the chat model's vision: either may exist without the other", () => {
    const config = validateConfig({
      model: { supportsImages: false },
      images: { apiBase: "http://127.0.0.1:8085" },
    });
    expect(config.model.supportsImages).toBe(false);
    expect(config.images?.apiBase).toBe("http://127.0.0.1:8085");
  });
});
