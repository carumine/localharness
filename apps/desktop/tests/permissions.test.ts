/**
 * The desktop shell answers permission requests itself, because Electron's own
 * default is to grant them. These cases are the whole policy: audio, on the
 * origin this process is serving, and nothing else — including nothing from the
 * origin of a server that has already been replaced by a workspace switch.
 */

import { describe, expect, it } from "vitest";
import { allowPermissionCheck, allowPermissionRequest } from "../src/window/permissions.js";

const origin = "http://127.0.0.1:52100";

describe("permission requests", () => {
  it("grants audio capture on the served origin", () => {
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: `${origin}/`, mediaTypes: ["audio"] },
        origin,
      ),
    ).toBe(true);
  });

  it("refuses video, even alongside audio", () => {
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: origin, mediaTypes: ["video"] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest(
        {
          permission: "media",
          requestingOrigin: origin,
          mediaTypes: ["audio", "video"],
        },
        origin,
      ),
    ).toBe(false);
  });

  it("refuses a request that does not say what it wants", () => {
    // Absence is not audio: an unnamed capture can be a camera.
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: origin, mediaTypes: [] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: origin, mediaTypes: ["unknown"] },
        origin,
      ),
    ).toBe(false);
  });

  it("refuses every other permission Electron would have granted", () => {
    for (const permission of [
      "geolocation",
      "notifications",
      "midi",
      "clipboard-read",
      "display-capture",
      "openExternal",
    ]) {
      expect(
        allowPermissionRequest(
          { permission, requestingOrigin: origin, mediaTypes: ["audio"] },
          origin,
        ),
      ).toBe(false);
    }
  });

  it("lets the served page write to the clipboard, and never read it", () => {
    // The copy buttons on answers and code blocks write; nothing reads, and a
    // page that renders model output must not see what was copied elsewhere.
    expect(
      allowPermissionRequest(
        { permission: "clipboard-sanitized-write", requestingOrigin: origin, mediaTypes: [] },
        origin,
      ),
    ).toBe(true);
    expect(
      allowPermissionCheck(
        { permission: "clipboard-sanitized-write", requestingOrigin: origin, mediaTypes: [] },
        origin,
      ),
    ).toBe(true);
    expect(
      allowPermissionRequest(
        { permission: "clipboard-sanitized-write", requestingOrigin: "http://evil.test", mediaTypes: [] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest(
        { permission: "clipboard-read", requestingOrigin: origin, mediaTypes: [] },
        origin,
      ),
    ).toBe(false);
  });

  it("refuses another origin, including one that merely starts the same way", () => {
    expect(
      allowPermissionRequest(
        {
          permission: "media",
          requestingOrigin: "http://127.0.0.1:52100.evil.test",
          mediaTypes: ["audio"],
        },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: "http://127.0.0.1:52101", mediaTypes: ["audio"] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: "file:///tmp/page.html", mediaTypes: ["audio"] },
        origin,
      ),
    ).toBe(false);
  });

  it("refuses everything while no server is being served", () => {
    // Between a workspace switch and the next listener there is no origin to be
    // the same as, and a request arriving then belongs to nothing.
    expect(
      allowPermissionRequest(
        { permission: "media", requestingOrigin: origin, mediaTypes: ["audio"] },
        undefined,
      ),
    ).toBe(false);
    expect(
      allowPermissionRequest({ permission: "media", mediaTypes: ["audio"] }, origin),
    ).toBe(false);
  });
});

describe("permission checks", () => {
  it("answers for an unnamed capture, which is how device lists are populated", () => {
    expect(
      allowPermissionCheck(
        { permission: "media", requestingOrigin: origin, mediaTypes: ["unknown"] },
        origin,
      ),
    ).toBe(true);
  });

  it("stays a check: video is still refused, and so is another origin", () => {
    expect(
      allowPermissionCheck(
        { permission: "media", requestingOrigin: origin, mediaTypes: ["video"] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionCheck(
        { permission: "media", requestingOrigin: "http://evil.test", mediaTypes: ["audio"] },
        origin,
      ),
    ).toBe(false);
    expect(
      allowPermissionCheck(
        { permission: "notifications", requestingOrigin: origin, mediaTypes: ["audio"] },
        origin,
      ),
    ).toBe(false);
  });
});
