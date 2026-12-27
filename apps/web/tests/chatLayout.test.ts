import { describe, expect, it } from "vitest";
import { WEB_HTML, WEB_STYLES } from "../src/page/assets.js";


/**
 * The chat column, and the defects that made the composer hard to reach.
 *
 * Every rule here was a real failure first: the box you type in floated in the
 * middle of an empty chat, fell off the bottom of a long one, and a new chat
 * opened onto a blank column that only a reload could repair. None of them
 * break a test that merely loads the page — they need a viewport and a
 * conversation — so they are pinned as rules about the markup and the sheet.
 */
describe("chat column layout", () => {
  it("places all four rows explicitly, because the banner is usually not a grid item", () => {
    // `hidden` means display:none, so with automatic placement the remaining
    // children slide up one row each: the conversation lands on the `auto`
    // track, grows to the height of the transcript, and pushes the composer off
    // a page that cannot scroll.
    expect(WEB_STYLES).toContain("grid-template-rows: auto auto minmax(0, 1fr) auto");
    for (const [child, row] of [
      [".topbar", 1],
      [".connection-banner", 2],
      [".conversation", 3],
      [".composer-wrap", 4],
    ] as const) {
      expect(WEB_STYLES).toContain(`.chat-column > ${child} { grid-row: ${row}; }`);
    }
  });

  it("keeps the banner the only thing that changes when the host reconnects", () => {
    // The banner is hidden while the host is reachable and shown while it is
    // not. With implicit placement that toggle silently re-laid out the whole
    // column, which is what made the defect look intermittent.
    expect(WEB_HTML).toContain('<div id="connectionBanner" class="connection-banner" hidden>');
  });

  it("opts an element with its own display rule back out of [hidden]", () => {
    // A display rule in the page's own sheet beats the UA's [hidden] rule, so
    // `hidden` alone would leave the element visible. The global rule covers
    // every control; when it was missing, the microphone
    // showed on a profile without transcription, Send beside Stop mid-turn.
    expect(WEB_STYLES).toContain(".drop-hint[hidden] { display: none; }");
    expect(WEB_STYLES).toContain("[hidden] { display: none !important; }");
  });

  it("does not animate the conversation's scrolling", () => {
    // Tail-following assigns scrollTop on every delta and re-reads the position
    // in a scroll listener. With an animated scroll the intermediate frames all
    // report "not at the bottom", the listener concludes the reader scrolled
    // away, and the log stops following halfway through an answer.
    expect(WEB_STYLES).not.toMatch(/\.conversation \{[^}]*scroll-behavior: smooth/);
  });
});

describe("retired copied-chat interface", () => {
  it("has no other-devices panel, dialog or styles", () => {
    for (const retired of ["otherDevices", "mirrorsPanel", "mirrorDialog"]) {
      expect(WEB_HTML).not.toContain(retired);
    }
    expect(WEB_STYLES).not.toContain("mirror-");
  });
});

describe("sidebar controls", () => {
  it("carries a control for the SSH policy the host already exposes", () => {
    // /api/ssh and setSshPolicy shipped without anything in the page able to
    // reach them: the policy was visible as a pill and unchangeable. What the
    // control does is exercised in tests/page/chrome.test.ts.
    expect(WEB_HTML).toContain('<select id="ssh"');
  });
});

describe("live tool output", () => {
  it("has a style for the tickers the host publishes", () => {
    // Behaviour — a ticker on the running call, gone when the call ends — is
    // exercised in tests/page/conversation.test.ts.
    expect(WEB_STYLES).toContain(".tool-ticker {");
  });
});
