/**
 * `/mirror` as the terminal runs it: what it says, what it asks, and the rule
 * that nothing leaves before the reader answers. The gate is a fake with the
 * same interface the session mounts, so a test that the command enabled
 * something means the command enabled something.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createMirrorInbox,
  mirrorEnvWithConfig,
  type MirrorGate,
  type MirrorSettings,
} from "@localharness/tools-node";
import {
  applyRemoteCommand,
  parseRemoteAnswer,
  remoteArrivalText,
  mirrorOriginLabel,
  remoteConfigFromEnv,
  remoteConfirmQuestion,
  remoteInboxText,
  remoteStartDetail,
  remoteStatusText,
  safeTerminalText,
  shortHub,
  type RemoteCommandDeps,
  type RemoteConfig,
  type RemoteInputHandle,
} from "../src/chat/remoteCommand.js";

/** A gate that records what was asked of it, with the real gate's behaviour flags. */
interface FakeGate extends MirrorGate {
  readonly enabledCalls: MirrorSettings[];
  readonly disableCalls: number;
}

const unusedFactory = (() => {
  throw new Error("the command never builds a sink");
}) as unknown as MirrorGate["factory"];

function fakeGate(chats = 1, start?: { hubUrl: string; host: string; redact: boolean }): FakeGate {
  const calls: MirrorSettings[] = [];
  let enabled = start !== undefined;
  let disableCalls = 0;
  let last = start ?? { hubUrl: "", host: "", redact: false };
  const gate: FakeGate = {
    get enabledCalls() {
      return calls;
    },
    get disableCalls() {
      return disableCalls;
    },
    factory: unusedFactory,
    enable(settings: MirrorSettings) {
      calls.push(settings);
      enabled = true;
      last = {
        hubUrl: settings.hubUrl,
        host: settings.host ?? "host",
        redact: settings.redact === true,
      };
    },
    async disable() {
      disableCalls += 1;
      enabled = false;
    },
    get enabled() {
      return enabled;
    },
    get hubUrl() {
      return last.hubUrl;
    },
    get hostLabel() {
      return last.host;
    },
    get redact() {
      return last.redact;
    },
    get chats() {
      return chats;
    },
    closeAll: async () => undefined,
  };
  return gate;
}

const tempDirs: string[] = [];

/** A token file the real reader accepts: private, long enough, one printable line. */
async function tokenPath(content = "a".repeat(43), mode = 0o600): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lh-remote-"));
  tempDirs.push(dir);
  const path = join(dir, "hub.token");
  await writeFile(path, content, "utf8");
  await chmod(path, mode);
  return path;
}

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

/** Deps with the answers the test wants to give, and what was asked and shown. */
function harness(
  gate: MirrorGate,
  options: {
    config?: Partial<RemoteConfig>;
    answers?: Array<string | undefined>;
    /** Whether this session picks up text a viewer leaves. Default yes. */
    acceptsInput?: boolean;
    /** Text already waiting in the inbox, oldest first. */
    waiting?: string[];
  } = {},
) {
  const answers = [...(options.answers ?? [])];
  const asked: string[] = [];
  const written: string[] = [];
  const configured: RemoteConfig = {
    hubUrl: "",
    tokenFile: "",
    host: "laptop",
    redact: false,
    ...options.config,
  };
  const inbox = createMirrorInbox();
  if (options.waiting !== undefined) {
    inbox.collect(
      options.waiting.map((text, index) => ({ id: `w${index + 1}`, text, at: `2026-11-23T11:0${index}:00Z` })),
      "chat-1",
    );
  }
  let accepts = options.acceptsInput ?? true;
  const input: RemoteInputHandle = {
    inbox,
    acceptsInput: () => accepts,
    setAcceptsInput: (on) => {
      accepts = on;
    },
  };
  const deps: RemoteCommandDeps = {
    gate,
    configured,
    ask: async (question: string) => {
      asked.push(question);
      return answers.shift();
    },
    write: (text: string) => {
      written.push(text);
    },
    input,
  };
  return { deps, asked, written, inbox, input };
}

describe("/mirror status", () => {
  it("says nothing has left a session that never mirrored", async () => {
    const gate = fakeGate();
    const { deps, written, asked } = harness(gate);
    const outcome = await applyRemoteCommand({ action: "status" }, deps);
    expect(outcome.level).toBe("info");
    expect(written.join("\n")).toContain("nothing has left this machine");
    expect(asked).toEqual([]);
  });

  it("names the hub, the label and the masking while the copy runs", async () => {
    const gate = fakeGate(2, { hubUrl: "https://pi.local:8443", host: "laptop", redact: true });
    const { deps, written } = harness(gate);
    await applyRemoteCommand({ action: "status" }, deps);
    const text = written.join("\n");
    expect(text).toContain("Mirroring on");
    expect(text).toContain("pi.local:8443");
    expect(text).toContain('as "laptop"');
    expect(text).toContain("2 chats");
    expect(text).toContain("credentials masked");
    expect(text).toContain("Nothing runs from the other device");
    expect(text).toContain("nothing is waiting from a viewer");
  });

  it("says what is waiting, and how to read it", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps, written } = harness(gate, { waiting: ["look at the test", "and then commit"] });
    await applyRemoteCommand({ action: "status" }, deps);
    const text = written.join("\n");
    expect(text).toContain("2 messages are waiting: /mirror inbox");
  });

  it("says when text from a viewer is not picked up at all", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps, written } = harness(gate, { acceptsInput: false });
    await applyRemoteCommand({ action: "status" }, deps);
    const text = written.join("\n");
    expect(text).toContain("cannot leave you text");
    expect(text).toContain("/mirror input on");
  });

  it("says what a stopped mirror leaves on the hub", async () => {
    const gate = fakeGate(1, { hubUrl: "http://pi.local:8080", host: "desktop", redact: false });
    await gate.disable();
    const { deps, written } = harness(gate);
    await applyRemoteCommand({ action: "status" }, deps);
    const text = written.join("\n");
    expect(text).toContain("Mirroring off");
    expect(text).toContain("last hub pi.local:8080");
    expect(text).toContain("stays until its retention removes it");
  });

  it("renders the same state without a hub as one line of advice", () => {
    const text = remoteStatusText({
      enabled: false,
      hubUrl: "",
      host: "",
      redact: false,
      chats: 0,
      acceptsInput: true,
      pending: 0,
    });
    expect(text).toContain("LOCALHARNESS_MIRROR_URL");
    expect(text).toContain("first event");
  });
});

describe("/mirror on", () => {
  it("shows what leaves and sends nothing when the answer is no", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps, written } = harness(gate, {
      config: { hubUrl: "https://pi.local", tokenFile: token },
      answers: [""],
    });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(gate.enabledCalls).toEqual([]);
    expect(gate.enabled).toBe(false);
    expect(outcome.text).toContain("not sent");
    const detail = written.join("\n");
    expect(detail).toContain("FIRST event");
    expect(detail).toContain("nothing on the hub can run here");
    expect(detail).toContain("What comes back is text, and only text");
    expect(detail).toContain("encrypted only if that hub");
  });

  it("asks for the hub and the token path when the environment has neither", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps, asked } = harness(gate, { answers: ["https://pi.local", token, "m"] });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(asked.length).toBe(3);
    expect(gate.enabled).toBe(true);
    expect(gate.enabledCalls[0]).toMatchObject({
      hubUrl: "https://pi.local",
      host: "laptop",
      redact: true,
    });
    expect(gate.enabledCalls[0]!.token).toBe("a".repeat(43));
    expect(outcome.text).toContain("credentials masked");
  });

  it("takes the hub from the environment and drops the trailing slash", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps } = harness(gate, {
      config: { hubUrl: "http://pi.local:8080/", tokenFile: token },
      answers: ["p"],
    });
    await applyRemoteCommand({ action: "on" }, deps);
    expect(gate.enabledCalls[0]!.hubUrl).toBe("http://pi.local:8080");
    expect(gate.enabledCalls[0]!.redact).toBe(false);
  });

  it("prefers the hub and token file named on the line over the environment", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps } = harness(gate, {
      config: { hubUrl: "http://elsewhere:8080", tokenFile: "/does/not/exist" },
      answers: ["m"],
    });
    await applyRemoteCommand(
      { action: "on", hub: "https://pi.local:8443", tokenFile: token },
      deps,
    );
    expect(gate.enabledCalls[0]).toMatchObject({
      hubUrl: "https://pi.local:8443",
      token: "a".repeat(43),
    });
  });

  it("does not send a second copy of a session that is already mirrored", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps, asked } = harness(gate, { answers: ["m"] });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(gate.enabledCalls).toEqual([]);
    expect(asked).toEqual([]);
    expect(outcome.text).toContain("already copying to pi.local");
  });

  it("refuses a hub that is not an http URL before asking anything", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps, asked } = harness(gate, {
      config: { hubUrl: "pi.local", tokenFile: token },
      answers: ["m"],
    });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("not a URL");
    expect(asked).toEqual([]);
    expect(gate.enabled).toBe(false);
  });

  it("refuses a token file other users can read, and never prints the token", async () => {
    const gate = fakeGate();
    const token = await tokenPath("b".repeat(40), 0o644);
    const { deps } = harness(gate, { config: { hubUrl: "https://pi.local", tokenFile: token } });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(outcome.level).toBe("error");
    expect(outcome.text).toContain("chmod 600");
    expect(outcome.text).not.toContain("b".repeat(10));
    expect(gate.enabled).toBe(false);
  });

  it("does not print a token pasted where its path should be", async () => {
    const gate = fakeGate();
    const pasted = "Zm9vYmFyLXRva2VuLXBhc3RlZC1ieS1taXN0YWtlLTAxMjM0NQ";
    const { deps } = harness(gate, { config: { hubUrl: "https://pi.local", tokenFile: pasted } });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(outcome.level).toBe("error");
    // Neither the whole value nor a recognisable piece of it: the message goes to
    // a terminal, a log or an editor dialog.
    expect(outcome.text).not.toContain(pasted.slice(0, 8));
    expect(outcome.text).toContain(`${pasted.length} characters`);
    expect(gate.enabled).toBe(false);
  });

  it("cancels on Ctrl+D at the hub question", async () => {
    const gate = fakeGate();
    const { deps } = harness(gate, { answers: [undefined] });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(outcome.level).toBe("info");
    expect(outcome.text).toBe("cancelled");
    expect(gate.enabled).toBe(false);
  });

  it("reports a hub with no token file as needing both halves", async () => {
    const gate = fakeGate();
    const { deps } = harness(gate, { answers: ["https://pi.local", ""] });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(outcome.level).toBe("warning");
    expect(outcome.text).toContain("both halves");
    expect(gate.enabled).toBe(false);
  });

  it("recommends masking only when the session was started with it", () => {
    expect(remoteConfirmQuestion(true)).toContain("(as this session was started)");
    expect(remoteConfirmQuestion(false)).not.toContain("as this session was started");
    for (const question of [remoteConfirmQuestion(true), remoteConfirmQuestion(false)]) {
      expect(question).toContain("[N]o (default N)");
    }
  });

  it("reads the answer as masked, plain or no", () => {
    expect(parseRemoteAnswer("m")).toBe("masked");
    expect(parseRemoteAnswer(" M ")).toBe("masked");
    expect(parseRemoteAnswer("p")).toBe("plain");
    expect(parseRemoteAnswer("")).toBe("no");
    expect(parseRemoteAnswer("yes")).toBe("no");
    expect(parseRemoteAnswer(undefined)).toBe("no");
  });
});

describe("/mirror off", () => {
  it("stops the copy and says what stays on the hub", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps } = harness(gate);
    const outcome = await applyRemoteCommand({ action: "off" }, deps);
    expect(gate.disableCalls).toBe(1);
    expect(gate.enabled).toBe(false);
    expect(outcome.text).toContain("stopped copying to pi.local");
    expect(outcome.text).toContain("retention");
  });

  it("answers without touching the gate when nothing was mirrored", async () => {
    const gate = fakeGate();
    const { deps } = harness(gate);
    const outcome = await applyRemoteCommand({ action: "off" }, deps);
    expect(gate.disableCalls).toBe(0);
    expect(outcome.level).toBe("info");
    expect(outcome.text).toContain("nothing has left this machine");
  });
});

describe("/mirror inbox", () => {
  const mirrored = () => fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });

  it("lists what a viewer left, oldest first, and says nothing ran", async () => {
    const { deps, written, inbox } = harness(mirrored(), {
      waiting: ["look at the test", "and then commit"],
    });
    const outcome = await applyRemoteCommand({ action: "inbox" }, deps);
    const text = written.join("\n");
    expect(text).toContain("2 messages a viewer left for this session, oldest first");
    expect(text).toContain("1. [11:00 UTC] look at the test");
    expect(text).toContain("2. [11:01 UTC] and then commit");
    expect(text).toContain("Nothing has been sent and nothing has run");
    expect(outcome.text).toContain("2 message(s) waiting");
    // Listing does not consume: the owner can read them again, or ignore them.
    expect(inbox.count).toBe(2);
  });

  it("names the chat the text belongs to when more than one is mirrored", async () => {
    const inbox = createMirrorInbox();
    inbox.collect([{ id: "a", text: "from one", at: "2026-11-23T11:00:00Z" }], "chat-a");
    inbox.collect([{ id: "b", text: "from the other", at: "2026-11-23T11:01:00Z" }], "chat-b");
    const text = remoteInboxText(inbox.pending(), inbox.dropped);
    expect(text).toContain("[chat-a] from one");
    expect(text).toContain("[chat-b] from the other");
  });

  it("says there is nothing waiting without inventing a message", async () => {
    const { deps, written } = harness(mirrored());
    const outcome = await applyRemoteCommand({ action: "inbox" }, deps);
    expect(written.join("\n")).toContain("Nothing waiting from a viewer.");
    expect(outcome.text).toContain("no text waiting");
  });

  it("throws the text away only when asked to", async () => {
    const gate = mirrored();
    const { deps, inbox } = harness(gate, { waiting: ["not needed after all"] });
    const outcome = await applyRemoteCommand({ action: "inbox", clear: true }, deps);
    expect(inbox.count).toBe(0);
    expect(outcome.text).toContain("threw away 1 message(s)");
    // Nothing was sent to the hub either: clearing is a local decision.
    expect(gate.enabledCalls).toEqual([]);
  });
});

describe("/mirror input", () => {
  it("takes the offer of text back while the copy keeps running", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps, input } = harness(gate);
    const outcome = await applyRemoteCommand({ action: "input", accept: false }, deps);
    expect(input.acceptsInput()).toBe(false);
    // The copy is untouched: only the mailbox closed.
    expect(gate.enabled).toBe(true);
    expect(gate.disableCalls).toBe(0);
    expect(outcome.text).toContain("stopped picking up text from a viewer");
  });

  it("says what is still here when the offer closes over a full inbox", async () => {
    const gate = fakeGate(1, { hubUrl: "https://pi.local", host: "laptop", redact: false });
    const { deps } = harness(gate, { waiting: ["one", "two"] });
    const outcome = await applyRemoteCommand({ action: "input", accept: false }, deps);
    expect(outcome.text).toContain("2 still here: /mirror inbox");
  });

  it("remembers the wish while nothing is mirrored, for the next enabling", async () => {
    const gate = fakeGate();
    const { deps, input } = harness(gate, { acceptsInput: false });
    const outcome = await applyRemoteCommand({ action: "input", accept: true }, deps);
    expect(input.acceptsInput()).toBe(true);
    expect(gate.enabled).toBe(false);
    expect(outcome.text).toContain("once the copy runs");
  });

  it("hands the inbox and the switch to the gate when the copy starts", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps, inbox } = harness(gate, {
      config: { hubUrl: "https://pi.local", tokenFile: token },
      answers: ["p"],
    });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    const settings = gate.enabledCalls[0]!;
    expect(settings.onInput).toBeDefined();
    expect(settings.acceptsInput?.()).toBe(true);
    // What the client reads comes back to the session's inbox, with the chat's id.
    settings.onInput?.([{ id: "m1", text: "from the phone", at: "2026-11-23T11:00:00Z" }], "chat-7");
    expect(inbox.pending().map((item) => item.text)).toEqual(["from the phone"]);
    expect(inbox.pending()[0]?.chatId).toBe("chat-7");
    expect(outcome.text).toContain("nothing runs from there");
    expect(outcome.text).toContain("a viewer may leave text");
  });

  it("does not offer the inbox in the answer when text is not picked up", async () => {
    const gate = fakeGate();
    const token = await tokenPath();
    const { deps } = harness(gate, {
      config: { hubUrl: "https://pi.local", tokenFile: token },
      answers: ["p"],
      acceptsInput: false,
    });
    const outcome = await applyRemoteCommand({ action: "on" }, deps);
    expect(gate.enabledCalls[0]?.acceptsInput?.()).toBe(false);
    expect(outcome.text).not.toContain("may leave text");
  });
});

describe("text from another machine, printed here", () => {
  it("strips escape sequences and control characters, keeps the words", () => {
    expect(safeTerminalText("test \u001b[31mred\u001b[0m end")).toBe("test red end");
    expect(safeTerminalText("t\u0000itle\u0007 line\n2")).toBe("title line 2");
    expect(safeTerminalText("osc \u001b]0;window\u0007 after")).toBe("osc after");
    expect(safeTerminalText("bell\u001b end")).toBe("bell end");
  });

  it("truncates a wall of text to one readable line", () => {
    const long = safeTerminalText("a".repeat(500), 40);
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith("…")).toBe(true);
  });

  it("keeps the arrival notice short and says nothing was sent", () => {
    const notice = remoteArrivalText(["first", "second"], 3);
    expect(notice).toContain('"first"');
    expect(notice).toContain("(and 1 more)");
    expect(notice).toContain("3 waiting");
    expect(notice).toContain("nothing was sent");
    expect(notice).toContain("/mirror inbox");
  });
});

describe("the confirmation text", () => {
  it("says what leaves, what stays, and that only text comes back", () => {
    const detail = remoteStartDetail("https://pi.local:8443", "laptop", 3);
    expect(detail).toContain("3 chats");
    expect(detail).toContain("pi.local:8443");
    expect(detail).toContain("every message and every tool result");
    expect(detail).toContain("FIRST event");
    expect(detail).toContain("the content of files they read");
    expect(detail).toContain("approvals: everything keeps running here");
    expect(detail).toContain("cannot approve a tool");
    expect(detail).toContain("only if you type it yourself");
    expect(detail).toContain("/mirror input off");
    expect(detail).toContain("encrypted only if that hub");
    expect(detail).toContain("plain http hub");
  });

  it("strips the scheme and the trailing slash from a hub", () => {
    expect(shortHub("http://pi.local:8080/")).toBe("pi.local:8080");
    expect(shortHub("https://mirror.example")).toBe("mirror.example");
  });

  it("reads the four environment variables the session can start with", () => {
    const config = remoteConfigFromEnv(
      {
        LOCALHARNESS_MIRROR_URL: " https://pi.local ",
        LOCALHARNESS_MIRROR_TOKEN_FILE: "/home/me/pi.token",
        LOCALHARNESS_MIRROR_HOST: " laptop ",
        LOCALHARNESS_MIRROR_REDACT: "ON",
      },
      "work",
    );
    expect(config).toEqual({
      hubUrl: "https://pi.local",
      tokenFile: "/home/me/pi.token",
      host: "laptop",
      redact: true,
      profile: "work",
    });
    expect(remoteConfigFromEnv({})).toEqual({ hubUrl: "", tokenFile: "", host: "", redact: false });
  });

  it("takes the hub and token file from config.yaml when the environment names none", () => {
    const file = { url: "http://hub.example:8080", tokenFile: "~/.localharness/mirror.token", host: "laptop" };
    expect(remoteConfigFromEnv(mirrorEnvWithConfig({}, file), "work")).toEqual({
      hubUrl: "http://hub.example:8080",
      tokenFile: "~/.localharness/mirror.token",
      host: "laptop",
      redact: false,
      profile: "work",
    });
    // A flag or a variable keeps the hub; the file still gives the token.
    expect(
      remoteConfigFromEnv(mirrorEnvWithConfig({ LOCALHARNESS_MIRROR_URL: "https://other.example" }, file)).hubUrl,
    ).toBe("https://other.example");
  });

  it("names where the hub came from: flag, then variable, then config.yaml", () => {
    const env = { LOCALHARNESS_MIRROR_URL: "https://env.example" };
    expect(mirrorOriginLabel({ flag: "https://flag.example", env, configUrl: "https://file.example" })).toBe(
      "--mirror-to",
    );
    expect(mirrorOriginLabel({ env, configUrl: "https://file.example" })).toBe("LOCALHARNESS_MIRROR_URL");
    expect(mirrorOriginLabel({ env: { LOCALHARNESS_MIRROR_URL: " " }, configUrl: "https://file.example" })).toBe(
      "config.yaml",
    );
    expect(mirrorOriginLabel({ env: {} })).toBeUndefined();
  });
});
