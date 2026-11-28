import { describe, expect, it } from "vitest";
import { WEB_HTML, WEB_STYLES } from "../src/page/assets.js";

/**
 * The rules that keep the chat usable on a phone. Every one of them
 * regresses silently: the page still loads, and the defect shows up only with
 * a phone in hand.
 */
describe("phone layout", () => {
  it("declares a viewport that exposes the safe areas and yields to the keyboard", () => {
    // Without viewport-fit=cover every env(safe-area-*) is 0 and the composer
    // ends up under the home bar. Without interactive-widget the keyboard
    // covers the layout instead of shrinking it.
    expect(WEB_HTML).toContain("viewport-fit=cover");
    expect(WEB_HTML).toContain("interactive-widget=resizes-content");
  });

  it("measures height in dvh, not only in vh", () => {
    // On iOS 100vh is the height WITHOUT the browser bar: the column overflows
    // the window and the composer falls off the edge of a page that cannot scroll.
    expect(WEB_STYLES).toContain("height: 100vh; height: 100dvh;");
    expect(WEB_STYLES).toContain("calc(100dvh - 32px)");
  });

  it("keeps the input at 16px on coarse pointers", () => {
    // Below 16px Safari zooms the page on focus and never zooms back out.
    expect(WEB_STYLES).toMatch(
      /@media \(pointer: coarse\)[\s\S]*\.composer textarea \{ font-size: 16px; \}/,
    );
  });

  it("reveals the history delete control where :hover does not exist", () => {
    // A real regression: .history-delete starts at opacity 0 and used to appear
    // only on hover, so no conversation could be deleted from a phone.
    expect(WEB_STYLES).toMatch(/\.history-delete \{[^}]*opacity: 0;/);
    expect(WEB_STYLES).toMatch(
      /@media \(pointer: coarse\)[\s\S]*\.history-delete \{ opacity: 1;/,
    );
  });

  it("keeps a sidebar reopen control outside the sliding mobile layout", () => {
    expect(WEB_HTML).toContain('id="sidebarReopen"');
    expect(WEB_STYLES).toMatch(
      /@media \(max-width: 760px\)[\s\S]*body\.sidebar-collapsed \.sidebar-reopen \{[\s\S]*position: fixed;[\s\S]*z-index: 40;/,
    );
    expect(WEB_STYLES).toContain("env(safe-area-inset-left)");
    expect(WEB_STYLES).toContain("env(safe-area-inset-top)");
  });

  it("respects the notch and home bar on all four sides", () => {
    for (const side of ["top", "bottom", "left", "right"]) {
      expect(WEB_STYLES).toContain(`env(safe-area-inset-${side})`);
    }
  });

  it("does not let the conversation bounce drag the page with it", () => {
    expect(WEB_STYLES).toContain("overscroll-behavior: contain");
  });
});
