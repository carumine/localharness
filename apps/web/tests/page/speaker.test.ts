// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost, type HostCall } from "./harness.js";

/**
 * The voice that reads answers, in a real DOM with a stand-in for the audio
 * hardware: when it speaks without being asked, what it asks and whom, which
 * voices it may use, and what makes it stop.
 */

let speaker: typeof import("../../src/page/conversation/speaker.js");
let composer: typeof import("../../src/page/composer/composer.js");
let microphone: typeof import("../../src/page/composer/microphone.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let preferences: typeof import("../../src/page/core/preferences.js");
let dom: typeof import("../../src/page/core/dom.js");
let state: typeof import("../../src/page/core/state.js");

const started = vi.fn();

class FakeAudioContext {
  state = "running";
  destination = {};
  resume(): Promise<void> {
    return Promise.resolve();
  }
  decodeAudioData(): Promise<object> {
    return Promise.resolve({});
  }
  createBufferSource(): object {
    return { buffer: null, connect() {}, start: started, stop() {}, addEventListener() {} };
  }
}

beforeAll(async () => {
  loadPage();
  speaker = await import("../../src/page/conversation/speaker.js");
  composer = await import("../../src/page/composer/composer.js");
  microphone = await import("../../src/page/composer/microphone.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  preferences = await import("../../src/page/core/preferences.js");
  dom = await import("../../src/page/core/dom.js");
  state = await import("../../src/page/core/state.js");
  composer.wireComposer();
  microphone.wireMicrophone();
});

let calls: HostCall[];

beforeEach(() => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  started.mockClear();
  ({ calls } = stubHost({
    "GET /api/chats": { body: { chats: [] } },
    "POST /api/messages": { status: 202, body: { accepted: true } },
    "POST /api/speak": { body: {} },
    "POST /api/stop": { status: 202, body: { accepted: true } },
  }));
  Object.assign(preferences.settings, { voiceEngine: "auto", autoplay: "profile" });
  // A profile whose speech service answers only dictated messages.
  host.renderBootstrapFromSnapshot(snapshot({ speech: { autoplay: "voice" } }));
  speaker.stopSpeaking();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const spoken = () => calls.filter((call) => call.path === "/api/speak").map((call) => call.body);

/** One exchange: a message sent from the composer, then the host's answer. */
async function exchange(options: { dictated: boolean; stop?: boolean }): Promise<void> {
  if (options.dictated) composer.insertDictation("what time is it");
  else dom.prompt.value = "what time is it";
  await composer.submit();
  host.handleHostMessage({ type: "turn_started" });
  host.handleHostMessage({ type: "delta", text: "It is noon." });
  if (options.stop) composer.stopTurn();
  host.handleHostMessage({ type: "turn_done" });
  await settle();
}

describe("reading an answer without being asked", () => {
  it("reads the answer to a dictated message, through the host", async () => {
    await exchange({ dictated: true });
    expect(spoken()).toEqual([{ text: "It is noon.", lang: "en" }]);
    expect(started).toHaveBeenCalledTimes(1);
    // Played through Web Audio, never through a media element.
    expect(document.querySelector("audio, video")).toBeNull();
  });

  it("keeps the answer to a typed message on the screen", async () => {
    await exchange({ dictated: false });
    expect(spoken()).toEqual([]);
  });

  it("never reads an answer this page stopped", async () => {
    await exchange({ dictated: true, stop: true });
    expect(spoken()).toEqual([]);
  });

  it("follows the reader's own rule over the profile's", async () => {
    preferences.settings.autoplay = "always";
    await exchange({ dictated: false });
    expect(spoken()).toHaveLength(1);
    preferences.settings.autoplay = "never";
    await exchange({ dictated: true });
    expect(spoken()).toHaveLength(1);
  });

  it("falls back to the profile's rule, and to 'voice' when the profile has none", () => {
    expect(speaker.autoplayRule()).toBe("voice");
    host.renderBootstrapFromSnapshot(snapshot({ speech: { autoplay: "always" } }));
    expect(speaker.autoplayRule()).toBe("always");
    host.renderBootstrapFromSnapshot(snapshot());
    expect(speaker.autoplayRule()).toBe("voice");
  });
});

describe("stopping the voice", () => {
  async function speakingAnswer(): Promise<HTMLButtonElement> {
    host.handleHostMessage({ type: "event", event: { type: "assistant_text", text: "A long answer." } });
    const button = dom.log.querySelector<HTMLButtonElement>(".turn.assistant .speak-button")!;
    button.click();
    await settle();
    expect(speaker.isSpeaking()).toBe(true);
    return button;
  }

  it("stops when the same 🔊 is pressed again", async () => {
    const button = await speakingAnswer();
    button.click();
    expect(speaker.isSpeaking()).toBe(false);
  });

  it("stops when a new message is sent over it", async () => {
    await speakingAnswer();
    dom.prompt.value = "next question";
    await composer.submit();
    expect(speaker.isSpeaking()).toBe(false);
  });

  it("stops when the microphone is pressed, so it does not record itself", async () => {
    await speakingAnswer();
    dom.micButton.click();
    expect(speaker.isSpeaking()).toBe(false);
  });

  it("stops when the profile's speech service goes away", async () => {
    await speakingAnswer();
    host.handleHostMessage({ type: "session_state", state: snapshot() });
    expect(speaker.isSpeaking()).toBe(false);
  });
});

describe("the device's own voices", () => {
  it("uses only voices that run on this device, never a network one", () => {
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal("speechSynthesis", {
      getVoices: () => [
        { name: "Cloud Voice", lang: "en-US", localService: false, voiceURI: "net", default: true },
        { name: "Local Voice", lang: "en-US", localService: true, voiceURI: "local", default: false },
      ],
      speak() {},
      cancel() {},
      resume() {},
    });
    expect(speaker.deviceVoices().map((voice) => voice.name)).toEqual(["Local Voice"]);
    host.renderBootstrapFromSnapshot(snapshot());
    expect(state.session.speechAutoplay).toBeUndefined();
    expect(speaker.activeVoiceEngine()).toBe("device");
  });

  it("hides 🔊 when no voice may read at all", () => {
    host.renderBootstrapFromSnapshot(snapshot({ events: [{ type: "assistant_text", text: "Hi." }] }));
    expect(speaker.activeVoiceEngine()).toBeUndefined();
    expect(dom.log.querySelector<HTMLButtonElement>(".speak-button")?.hidden).toBe(true);
  });
});
