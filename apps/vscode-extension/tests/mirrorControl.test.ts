/**
 * The "+" → Remote control switch, from the reader's click to the gate.
 *
 * What is under test is a decision, not a transport: the switch must ask for
 * what it is missing, refuse to start on a hub or a token file that is not
 * usable, say what leaves before anything does, and never let the token or its
 * path reach anything the webview sees. The gate is the real one, so the state
 * the switch reports is the state the mirror is actually in; no network is
 * involved, because a gate only dials once events start flowing.
 */

import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createChatStorage, createMirrorGate } from "@localharness/tools-node";
import type { MirrorFetch, MirrorFetchInit, MirrorFetchReply } from "@localharness/tools-node";
import {
  createMirrorControl,
  stopDetail,
  type MirrorControlConfig,
  type MirrorControlUi,
} from "../src/chat/mirrorControl.js";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const TOKEN = "hub-token-for-tests-0123456789abcdef";

interface Answers {
  hubUrl?: string;
  tokenFile?: string;
  start?: "masked" | "plain";
  stop?: boolean;
}

/** A dialog script that records what it was asked, in order. */
function fakeUi(answers: Answers) {
  const asked: string[] = [];
  const shown: { kind: "inform" | "error"; text: string }[] = [];
  const ui: MirrorControlUi = {
    async askHubUrl(defaultValue) {
      asked.push(`hubUrl:${defaultValue}`);
      return answers.hubUrl;
    },
    async askTokenFile(defaultValue) {
      asked.push(`tokenFile:${defaultValue}`);
      return answers.tokenFile;
    },
    async confirmStart(detail) {
      asked.push(`confirmStart:${detail}`);
      return answers.start;
    },
    async confirmStop(detail) {
      asked.push(`confirmStop:${detail}`);
      return answers.stop === true;
    },
    inform: (text) => shown.push({ kind: "inform", text }),
    error: (text) => shown.push({ kind: "error", text }),
  };
  return {
    ui,
    asked,
    shown,
    confirmDetail: (): string => asked.find((entry) => entry.startsWith("confirmStart:")) ?? "",
  };
}

async function tokenFile(content = TOKEN): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lh-mirror-ui-"));
  const path = join(dir, "mirror-token");
  await writeFile(path, `${content}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

function configured(overrides: Partial<MirrorControlConfig> = {}): MirrorControlConfig {
  return { hubUrl: "", tokenFile: "", host: "laptop", redact: false, ...overrides };
}

function harness(answers: Answers, config: Partial<MirrorControlConfig> = {}) {
  const gate = createMirrorGate();
  const dialog = fakeUi(answers);
  let stateReports = 0;
  const control = createMirrorControl({
    gate,
    ui: dialog.ui,
    configured: () => configured(config),
    onState: () => {
      stateReports += 1;
    },
  });
  return { gate, control, dialog, get stateReports() { return stateReports; } };
}

describe("the remote control switch", () => {
  it("asks for the hub and the token file when nothing is configured, then lights the gate", async () => {
    const file = await tokenFile();
    const { gate, control, dialog } = harness({
      hubUrl: "http://pi.local:8080",
      tokenFile: file,
      start: "masked",
    });

    await control.toggle();

    expect(dialog.asked[0]).toBe("hubUrl:");
    expect(dialog.asked[1]).toBe("tokenFile:");
    expect(gate.enabled).toBe(true);
    expect(gate.hubUrl).toBe("http://pi.local:8080");
    expect(gate.hostLabel).toBe("laptop");
    expect(gate.redact).toBe(true);
    expect(dialog.shown.map((entry) => entry.kind)).toEqual(["inform"]);
  });

  it("asks nothing when the settings already name the hub and its token file", async () => {
    const file = await tokenFile();
    const { gate, control, dialog } = harness(
      { start: "plain" },
      { hubUrl: "http://pi.local:8080", tokenFile: file },
    );

    await control.toggle();

    expect(dialog.asked.some((entry) => entry.startsWith("hubUrl:"))).toBe(false);
    expect(dialog.asked.some((entry) => entry.startsWith("tokenFile:"))).toBe(false);
    expect(gate.enabled).toBe(true);
    // The reader chose "as recorded", so the copy keeps what the transcript holds.
    expect(gate.redact).toBe(false);
  });

  it("says what leaves before anything does, and the promise about what does not", async () => {
    const file = await tokenFile();
    const { control, dialog } = harness({
      hubUrl: "http://pi.local:8080",
      tokenFile: file,
      start: "masked",
    });
    await control.toggle();

    const detail = dialog.confirmDetail();
    expect(detail).toContain("pi.local:8080");
    expect(detail).toContain('"laptop"');
    expect(detail).toContain("FIRST event");
    expect(detail).toContain("the model, the tools, the files and the approvals");
    expect(detail).toContain("cannot run anything there");
    // What may come back is said too, and said as what it is: text that waits for
    // a person, never a command that runs something.
    expect(detail).toContain("What can come back");
    expect(detail).toContain("draft");
    expect(detail).toContain("only if you press Send");
    expect(detail).toContain("encrypted only if that hub");
    expect(detail).toContain("unencrypted");
    expect(stopDetail("http://pi.local:8080")).toContain("retention");
  });

  it("starts nothing when the reader backs out of the confirmation", async () => {
    const file = await tokenFile();
    const { gate, control, dialog } = harness({
      hubUrl: "http://pi.local:8080",
      tokenFile: file,
      start: undefined,
    });

    await control.toggle();

    expect(gate.enabled).toBe(false);
    expect(dialog.shown).toEqual([]);
    // The badge is refreshed even after a refusal, so it can never show a state
    // the host does not have.
    expect(control.report().enabled).toBe(false);
  });

  it("refuses a hub that is not http and never reaches the confirmation", async () => {
    const file = await tokenFile();
    const { gate, control, dialog } = harness({
      hubUrl: "ftp://pi.local",
      tokenFile: file,
      start: "masked",
    });

    await control.toggle();

    expect(gate.enabled).toBe(false);
    expect(dialog.asked.some((entry) => entry.startsWith("confirmStart:"))).toBe(false);
    expect(dialog.shown.map((entry) => entry.kind)).toEqual(["error"]);
  });

  it("refuses a token file that other users can read, without naming the token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-mirror-ui-"));
    const path = join(dir, "loose-token");
    await writeFile(path, `${TOKEN}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(path, 0o644);
    const { gate, control, dialog } = harness({
      hubUrl: "http://pi.local:8080",
      tokenFile: path,
      start: "masked",
    });

    await control.toggle();

    expect(gate.enabled).toBe(false);
    expect(dialog.shown).toHaveLength(1);
    expect(dialog.shown[0]?.kind).toBe("error");
    expect(dialog.shown[0]?.text).toContain(path);
    expect(dialog.shown[0]?.text).not.toContain(TOKEN);
  });

  it("puts the mirror out when asked, and leaves it lit when refused", async () => {
    const file = await tokenFile();
    const started = harness({ hubUrl: "http://pi.local:8080", tokenFile: file, start: "masked" });
    await started.control.toggle();
    expect(started.gate.enabled).toBe(true);

    const staying = createMirrorControl({
      gate: started.gate,
      ui: fakeUi({ stop: false }).ui,
      configured: () => configured(),
      onState: () => undefined,
    });
    await staying.toggle();
    expect(started.gate.enabled).toBe(true);

    const stopping = createMirrorControl({
      gate: started.gate,
      ui: fakeUi({ stop: true }).ui,
      configured: () => configured(),
      onState: () => undefined,
    });
    await stopping.toggle();
    expect(started.gate.enabled).toBe(false);
    // The hub of the last enabling stays readable: the badge says where the copy
    // went, not only that nothing is going now.
    expect(stopping.report().hubUrl).toBe("http://pi.local:8080");
    expect(stopping.report().enabled).toBe(false);
  });

  it("reports the state without the token or its path", async () => {
    const file = await tokenFile();
    const { control } = harness(
      { start: "masked" },
      { hubUrl: "http://pi.local:8080", tokenFile: file, profile: "flash" },
    );
    await control.toggle();

    const report = control.report();
    expect(report).toEqual({
      enabled: true,
      hubUrl: "http://pi.local:8080",
      host: "laptop",
      redact: true,
      chats: 0,
      acceptsInput: true,
      waiting: 0,
    });
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    expect(JSON.stringify(report)).not.toContain(file);
  });

  it("remembers the hub and the token file of a session, so switching twice needs no typing", async () => {
    const file = await tokenFile();
    const gate = createMirrorGate();
    // One window, one switch, three presses: on, off, on again. Only the first
    // press may ask, because the second and third are the same decision made
    // again, and a reader who just typed a path should not have to type it twice.
    const script: Answers[] = [
      { hubUrl: "http://pi.local:8080", tokenFile: file, start: "masked" },
      { stop: true },
      { start: "masked" },
    ];
    const dialog = fakeUi({});
    // A script entry with no answer for a box means the reader pressed Enter on
    // whatever the box was already holding — which is the point of remembering.
    const ui: MirrorControlUi = {
      askHubUrl: (defaultValue) => {
        dialog.asked.push(`hubUrl:${defaultValue}`);
        return Promise.resolve(script[0]?.hubUrl ?? defaultValue);
      },
      askTokenFile: (defaultValue) => {
        dialog.asked.push(`tokenFile:${defaultValue}`);
        return Promise.resolve(script[0]?.tokenFile ?? defaultValue);
      },
      confirmStart: () => Promise.resolve(script[0]?.start),
      confirmStop: () => Promise.resolve(script[0]?.stop === true),
      inform: () => undefined,
      error: () => undefined,
    };
    const control = createMirrorControl({
      gate,
      ui,
      configured: () => configured(),
      onState: () => undefined,
    });

    await control.toggle();
    expect(gate.enabled).toBe(true);
    script.shift();

    await control.toggle();
    expect(gate.enabled).toBe(false);
    script.shift();

    await control.toggle();
    expect(gate.enabled).toBe(true);
    expect(dialog.asked).toEqual([
      "hubUrl:",
      "tokenFile:",
      "hubUrl:http://pi.local:8080",
      `tokenFile:${file}`,
    ]);
  });

  it("reports the state once per toggle, whatever the outcome", async () => {
    const file = await tokenFile();
    const refused = harness({ hubUrl: "http://pi.local:8080", tokenFile: file, start: undefined });
    await refused.control.toggle();
    expect(refused.stateReports).toBe(1);

    const failed = harness({ hubUrl: "ftp://pi.local", tokenFile: file, start: "masked" });
    await failed.control.toggle();
    expect(failed.stateReports).toBe(1);

    const started = harness({ hubUrl: "http://pi.local:8080", tokenFile: file, start: "masked" });
    await started.control.toggle();
    expect(started.stateReports).toBe(1);
  });
});

// ── the mailbox: from the other machine's text to the composer's draft ────

/**
 * These run the real client against a hub that holds the owner's read open the
 * way `MirrorStore` does, because the two things worth testing are invisible to a
 * mock: that the offer travels on the batch — so the box on the other screen
 * appears and disappears with it — and that text reaches the view exactly once and
 * stays counted until the view says it is on screen.
 *
 * The hub here never lets a read time out on its own, so nothing in these tests
 * depends on how fast the machine is: `dropHeld()` plays the part of the wait
 * expiring, and `redeliver()` the part of a read whose bytes were written and then
 * lost, which is why delivery is at-least-once.
 */

interface HubPost {
  from: number;
  texts: string[];
  acceptsInput: boolean | undefined;
}

interface HeldRead {
  answer: (inputs: unknown[]) => void;
  timer: ReturnType<typeof setTimeout>;
}

function fakeHub() {
  const posts: HubPost[] = [];
  const queue: { id: string; text: string; at: string }[] = [];
  /** The `?wait` of every read the owner made: "it stopped asking" is checkable. */
  const waits: number[] = [];
  let delivered: { id: string; text: string; at: string }[] = [];
  let stored = 0;
  let held: HeldRead | undefined;

  const reply = (body: unknown): MirrorFetchReply => ({
    status: 200,
    text: async () => JSON.stringify(body),
  });
  const take = () => {
    delivered = queue.splice(0, queue.length);
    return delivered;
  };

  const fetchImpl: MirrorFetch = async (url: string, init: MirrorFetchInit): Promise<MirrorFetchReply> => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/input")) {
      const waitMs = Number(parsed.searchParams.get("wait"));
      waits.push(Number.isFinite(waitMs) ? waitMs : 0);
      if (queue.length > 0) return reply({ inputs: take() });
      return await new Promise<MirrorFetchReply>((resolve) => {
        const entry: HeldRead = {
          answer: (inputs) => {
            if (held === entry) held = undefined;
            resolve(reply({ inputs }));
          },
          timer: setTimeout(() => {
            if (held === entry) held = undefined;
            resolve(reply({ inputs: [] }));
          }, Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 60_000),
        };
        held = entry;
        init.signal?.addEventListener(
          "abort",
          () => {
            if (held === entry) {
              held = undefined;
              clearTimeout(entry.timer);
            }
            resolve({ status: 0, text: async () => "" });
          },
          { once: true },
        );
      });
    }
    if (init.method === "DELETE") {
      stored = 0;
      return reply({ ok: true, removed: true });
    }
    const body = JSON.parse(String(init.body)) as {
      from: number;
      events: { text?: string }[];
      reset?: boolean;
      acceptsInput?: boolean;
    };
    if (body.reset === true) stored = 0;
    if (body.from !== stored) {
      return { status: 409, text: async () => JSON.stringify({ error: "sequence", expected: stored }) };
    }
    const texts = body.events.map((event) => String(event.text ?? ""));
    posts.push({ from: body.from, texts, acceptsInput: body.acceptsInput });
    stored += texts.length;
    return reply({ ok: true, stored });
  };

  return {
    fetchImpl,
    posts,
    waits,
    get asked(): number {
      return waits.length;
    },
    /** A viewer leaves text: it queues, and it wakes whoever is waiting for it. */
    leave(...texts: string[]): void {
      for (const text of texts) queue.push({ id: `in-${queue.length + 1}`, text, at: "2026-11-23T11:00:00Z" });
      const entry = held;
      if (entry === undefined) return;
      held = undefined;
      clearTimeout(entry.timer);
      entry.answer(take());
    },
    /** The same batch again: at-least-once delivery, as a hung-up read looks. */
    redeliver(): void {
      const entry = held;
      if (entry === undefined) return;
      held = undefined;
      clearTimeout(entry.timer);
      entry.answer(delivered);
    },
    /** The wait expiring: an empty answer, which is what the hub sends then. */
    dropHeld(): void {
      const entry = held;
      if (entry === undefined) return;
      held = undefined;
      clearTimeout(entry.timer);
      entry.answer([]);
    },
  };
}

function events(count: number, mark: string): TranscriptEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    seq: index,
    timestamp: `2026-11-23T10:0${index}:00Z`,
    text: `${mark} ${index}`,
  })) as unknown as TranscriptEvent[];
}

/** One window with a chat running and the mirror lit through the control. */
async function mailboxHarness() {
  const gate = createMirrorGate();
  const hub = fakeHub();
  const drafts: string[][] = [];
  let stateReports = 0;
  const control = createMirrorControl({
    gate,
    ui: fakeUi({ stop: true }).ui,
    configured: () => configured(),
    onState: () => {
      stateReports += 1;
    },
    onViewerText: (texts) => drafts.push([...texts]),
  });
  const dir = await mkdtemp(join(tmpdir(), "lh-mirror-draft-"));
  const storage = createChatStorage({ transcriptsDirectory: join(dir, "chats"), mirror: gate.factory });
  const rec = storage.openWriter("/home/user/work/app");
  // Through the control and not straight into the gate: the mailbox is attached
  // there, and these tests are about the mailbox.
  control.enableFromSettings({
    hubUrl: "http://hub.local:4318",
    token: TOKEN,
    host: "laptop",
    flushDelayMs: 5,
    inputWaitMs: 60_000,
    fetchImpl: hub.fetchImpl,
  });
  return {
    gate,
    hub,
    control,
    drafts,
    rec,
    get stateReports() {
      return stateReports;
    },
  };
}

describe("the mailbox a viewer fills", () => {
  it("carries the offer on the batch and hands the text to the view once", async () => {
    const h = await mailboxHarness();
    for (const event of events(2, "rounds")) h.rec.listener(event);
    await h.rec.flush();
    await wait(80);

    // The hub learns the offer from the batch: without it the box never appears
    // on the other screen, so this is the switch seen from the far end.
    expect(h.hub.posts.at(-1)?.acceptsInput).toBe(true);

    h.hub.leave("stop at function 3");
    await wait(60);
    expect(h.drafts).toEqual([["stop at function 3"]]);
    expect(h.control.report().waiting).toBe(1);

    const before = h.stateReports;
    h.control.ackViewerText(1);
    expect(h.control.report().waiting).toBe(0);
    expect(h.control.pendingViewerText()).toHaveLength(0);
    expect(h.stateReports).toBe(before + 1);
    // An ack for nothing is not a change, and does not redraw anything.
    h.control.ackViewerText(1);
    expect(h.stateReports).toBe(before + 1);
  });

  it("does not turn a redelivery into a second message", async () => {
    const h = await mailboxHarness();
    for (const event of events(1, "rounds")) h.rec.listener(event);
    await h.rec.flush();
    await wait(80);

    h.hub.leave("only once");
    await wait(60);
    h.hub.redeliver();
    await wait(60);

    expect(h.drafts).toEqual([["only once"]]);
    expect(h.control.report().waiting).toBe(1);
  });

  it("stops asking once the owner closes the mailbox, and says so on the batch", async () => {
    const h = await mailboxHarness();
    for (const event of events(1, "rounds")) h.rec.listener(event);
    await h.rec.flush();
    await wait(80);
    expect(h.hub.posts.at(-1)?.acceptsInput).toBe(true);

    h.control.setInputAccept(false);
    expect(h.control.report().acceptsInput).toBe(false);
    // The read that was already open is answered and not replaced: from here the
    // hub has nothing to hand over, and the box there goes away with the flag.
    h.hub.dropHeld();
    await wait(60);
    const asked = h.hub.asked;

    h.rec.listener(events(1, "beyond")[0]!);
    await h.rec.flush();
    await wait(80);
    expect(h.hub.posts.at(-1)?.acceptsInput).toBe(false);

    h.hub.leave("does not arrive");
    await wait(120);
    expect(h.drafts).toEqual([]);
    expect(h.hub.asked).toBe(asked);
  });

  it("opens again from the same item, without asking anything", async () => {
    const h = await mailboxHarness();
    for (const event of events(1, "rounds")) h.rec.listener(event);
    await h.rec.flush();
    await wait(80);

    h.control.setInputAccept(false);
    h.hub.dropHeld();
    await wait(60);
    const before = h.hub.asked;
    h.control.setInputAccept(true);
    expect(h.control.report().acceptsInput).toBe(true);
    // Reopening is a request to read again, not a request to be asked about it.
    await wait(120);
    expect(h.hub.asked).toBeGreaterThan(before);
    h.hub.leave("back in again");
    await wait(60);
    expect(h.drafts).toEqual([["back in again"]]);
  });

  it("keeps what arrived with no view listening, and offers it again to the next one", async () => {
    const h = await mailboxHarness();
    for (const event of events(1, "rounds")) h.rec.listener(event);
    await h.rec.flush();
    await wait(80);

    h.hub.leave("while nobody was watching");
    await wait(60);
    // Not acked: the hub has forgotten it, so this is the only copy on this machine.
    expect(h.control.pendingViewerText().map((item) => item.text)).toEqual(["while nobody was watching"]);
    expect(h.control.report().waiting).toBe(1);

    // Stopping the copy hands them over one last time instead of losing them with
    // the connection: they are the viewer's words, not the mirror's.
    await h.control.toggle();
    expect(h.gate.enabled).toBe(false);
    expect(h.drafts).toEqual([["while nobody was watching"], ["while nobody was watching"]]);
  });

  it("says nothing twice when the mailbox was already that way", async () => {
    const h = await mailboxHarness();
    const before = h.stateReports;
    h.control.setInputAccept(true); // it opened that way
    expect(h.stateReports).toBe(before);
    h.control.setInputAccept(false);
    expect(h.stateReports).toBe(before + 1);
    h.control.setInputAccept(false);
    expect(h.stateReports).toBe(before + 1);
  });
});
