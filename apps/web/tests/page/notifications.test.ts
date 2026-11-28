// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { translate } from "../../src/page/i18n.js";
import { loadPage, settle, stubHost } from "./harness.js";

/**
 * The notifications section of the settings and the page's presence reports.
 * happy-dom has no service worker or push manager, which is exactly the case
 * of Safari on an iPhone outside a Home Screen app and of plain HTTP: the
 * section must say what to do instead of offering a button that cannot work.
 */

let notifications: typeof import("../../src/page/chrome/notifications.js");

beforeAll(async () => {
  loadPage();
  notifications = await import("../../src/page/chrome/notifications.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const en = (key: Parameters<typeof translate>[1]) => translate("en", key);

describe("notifications in the page", () => {
  it("labels a device by its kind and browser, nothing more", () => {
    expect(
      notifications.deviceLabel(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("iPhone · Safari");
    expect(
      notifications.deviceLabel(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      ),
    ).toBe("Linux · Chrome");
  });

  it("says what to do where push is not available, and hides the buttons", async () => {
    const host = stubHost();
    await notifications.renderNotifications();
    const status = document.querySelector("#notifyStatus")?.textContent;
    expect([en("notifyIosHint"), en("notifyUnsupported"), en("notifyNeedsHttps")]).toContain(status);
    expect(document.querySelector<HTMLButtonElement>("#notifyEnable")?.hidden).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#notifyTest")?.hidden).toBe(true);
    expect(host.calls).toEqual([]);
  });

  it("puts its id and visibility on the stream URL and reports changes", async () => {
    const host = stubHost({ "POST /api/presence": { body: { known: true } } });
    expect(notifications.eventsUrl()).toBe(`/api/events?client=${notifications.pageClientId}&visible=1`);
    notifications.wirePresence();
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(host.calls).toContainEqual({
      method: "POST",
      path: "/api/presence",
      body: { client: notifications.pageClientId, visible: true },
    });
  });
});
