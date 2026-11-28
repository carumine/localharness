// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPage, settle, snapshot, stubHost, toastTexts, type HostCall } from "./harness.js";

/**
 * The microphone in a real DOM, with a recorder and an audio pipeline standing
 * in for the hardware: what is uploaded and where, where the words go, and
 * that the capture is always released.
 */

let microphone: typeof import("../../src/page/composer/microphone.js");
let wav: typeof import("../../src/page/composer/wav.js");
let host: typeof import("../../src/page/conversation/hostEvents.js");
let preferences: typeof import("../../src/page/core/preferences.js");
let dom: typeof import("../../src/page/core/dom.js");
let state: typeof import("../../src/page/core/state.js");

class FakeRecorder {
  static isTypeSupported(type: string): boolean {
    return type === "audio/webm";
  }
  static last: FakeRecorder | undefined;
  state = "inactive";
  readonly options: unknown;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(_stream: unknown, options: unknown) {
    this.options = options;
    FakeRecorder.last = this;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  start(): void {
    this.state = "recording";
  }
  stop(): void {
    this.state = "inactive";
    this.emit("dataavailable", { data: new Blob(["captured audio"], { type: "audio/webm" }) });
    this.emit("stop", {});
  }
  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** Decoding and resampling as the browser's audio pipeline would answer them. */
class FakeAudioContext {
  state = "running";
  destination = {};
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  decodeAudioData(): Promise<object> {
    return Promise.resolve({ duration: 0.25, sampleRate: 48_000, getChannelData: () => new Float32Array(12_000) });
  }
}

class FakeOfflineAudioContext {
  destination = {};
  constructor(
    readonly channels: number,
    readonly frames: number,
    readonly sampleRate: number,
  ) {}
  createBufferSource(): object {
    return { buffer: null, connect() {}, start() {} };
  }
  startRendering(): Promise<object> {
    return Promise.resolve({ getChannelData: () => new Float32Array(this.frames).fill(0.5) });
  }
}

const track = { stop: vi.fn() };

beforeAll(async () => {
  loadPage();
  microphone = await import("../../src/page/composer/microphone.js");
  wav = await import("../../src/page/composer/wav.js");
  host = await import("../../src/page/conversation/hostEvents.js");
  preferences = await import("../../src/page/core/preferences.js");
  dom = await import("../../src/page/core/dom.js");
  state = await import("../../src/page/core/state.js");
  microphone.wireMicrophone();
});

let calls: HostCall[];

beforeEach(() => {
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
  });
  track.stop.mockClear();
  ({ calls } = stubHost({
    "GET /api/chats": { body: { chats: [] } },
    "POST /api/transcribe": { body: { text: "hello world" } },
    "POST /api/messages": { status: 202, body: { accepted: true } },
  }));
  preferences.settings.autoSend = false;
  dom.prompt.value = "";
  host.renderBootstrapFromSnapshot(snapshot({ transcription: { maxSeconds: 60 } }));
  document.querySelector("#toasts")!.replaceChildren();
});

afterEach(() => {
  microphone.discardRecording();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function record(): Promise<void> {
  dom.micButton.click();
  await settle();
  expect(microphone.currentMicPhase()).toBe("recording");
}

describe("dictation", () => {
  it("uploads 16 kHz mono WAV to the host and puts the words in the composer, unsent", async () => {
    await record();
    expect((FakeRecorder.last!.options as { mimeType?: string }).mimeType).toBe("audio/webm");
    dom.micButton.click();
    await settle();
    await settle();
    const upload = calls.find((call) => call.path === "/api/transcribe");
    expect(upload?.method).toBe("POST");
    const bytes = Uint8Array.from(atob(upload!.body.audio), (character) => character.charCodeAt(0));
    const header = new DataView(bytes.buffer);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("RIFF");
    expect(header.getUint16(22, true)).toBe(1);
    expect(header.getUint32(24, true)).toBe(16_000);
    expect(dom.prompt.value).toBe("hello world");
    expect(state.conversation.composerFromVoice).toBe(true);
    expect(calls.some((call) => call.path === "/api/messages")).toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(microphone.currentMicPhase()).toBe("idle");
  });

  it("sends at once only when the reader chose to", async () => {
    preferences.settings.autoSend = true;
    await record();
    dom.micButton.click();
    await settle();
    await settle();
    expect(calls.find((call) => call.path === "/api/messages")?.body).toMatchObject({ text: "hello world" });
  });

  it("stops at the profile's ceiling and keeps what was said", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    host.renderBootstrapFromSnapshot(snapshot({ transcription: { maxSeconds: 2 } }));
    dom.micButton.click();
    await vi.waitFor(() => expect(microphone.currentMicPhase()).toBe("recording"));
    vi.advanceTimersByTime(2_250);
    vi.useRealTimers();
    await settle();
    await settle();
    expect(toastTexts().some((text) => text.includes("2"))).toBe(true);
    expect(calls.some((call) => call.path === "/api/transcribe")).toBe(true);
  });
});

describe("releasing the microphone", () => {
  it("throws a cancelled recording away and releases the capture", async () => {
    await record();
    dom.micCancel.click();
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(microphone.currentMicPhase()).toBe("idle");
    expect(calls.some((call) => call.path === "/api/transcribe")).toBe(false);
  });

  it("drops a recording when the profile stops offering the service", async () => {
    await record();
    host.handleHostMessage({ type: "session_state", state: snapshot() });
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(microphone.currentMicPhase()).toBe("idle");
    expect(dom.micButton.hidden).toBe(true);
    expect(calls.some((call) => call.path === "/api/transcribe")).toBe(false);
  });

  it("says why when the browser refuses the microphone", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => { throw new DOMException("denied", "NotAllowedError"); }) },
    });
    dom.micButton.click();
    await settle();
    expect(microphone.currentMicPhase()).toBe("idle");
    expect(toastTexts()).toHaveLength(1);
  });
});

describe("the recording format", () => {
  it("asks for webm first and falls back to Safari's mp4", () => {
    expect(microphone.RECORDER_TYPES[0]).toBe("audio/webm;codecs=opus");
    expect(microphone.RECORDER_TYPES.at(-1)).toBe("audio/mp4");
    expect(wav.TARGET_SAMPLE_RATE).toBe(16_000);
  });

  it("writes a canonical WAV header and clamps samples instead of wrapping them", () => {
    const bytes = wav.encodeWav(new Float32Array([0, 1, -1, 2, -2]), 16_000);
    const view = new DataView(bytes.buffer);
    expect(bytes).toHaveLength(44 + 10);
    expect(String.fromCharCode(...bytes.subarray(8, 16))).toBe("WAVEfmt ");
    expect(view.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((index) => view.getInt16(44 + index * 2, true))).toEqual([0, 32767, -32767, 32767, -32767]);
  });

  it("encodes large recordings in base64 without overflowing the stack", () => {
    const bytes = new Uint8Array(100_000).map((_, index) => index % 256);
    const decoded = Uint8Array.from(atob(wav.base64FromBytes(bytes)), (character) => character.charCodeAt(0));
    expect(decoded).toEqual(bytes);
  });
});
