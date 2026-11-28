import { describe, expect, it } from "vitest";
import {
  parseSessionInput,
  renderProfileList,
  resolveNamedTarget,
  type ProfileChoice,
} from "../src/chat/commands.js";

const PROFILES: ProfileChoice[] = [
  { name: "long64k", model: "local-model", location: "local" },
  { name: "qwen-cloud", model: "qwen-max", location: "remote" },
];

describe("parseSessionInput", () => {
  it("treats anything without a leading slash as a message", () => {
    expect(parseSessionInput("  fix the parser  ")).toEqual({
      kind: "message",
      text: "fix the parser",
    });
    // A slash inside the text is not a command: only the first character is.
    expect(parseSessionInput("use and/or here")).toEqual({
      kind: "message",
      text: "use and/or here",
    });
  });

  it("recognises the profile commands", () => {
    expect(parseSessionInput("/profile")).toEqual({ kind: "list_profiles" });
    expect(parseSessionInput("/profile  qwen-cloud")).toEqual({
      kind: "switch_profile",
      name: "qwen-cloud",
    });
    expect(parseSessionInput("/exit")).toEqual({ kind: "exit" });
    expect(parseSessionInput("/help")).toEqual({ kind: "help" });
  });

  it("recognises /record and its four actions, and nothing else", () => {
    expect(parseSessionInput("/record")).toEqual({ kind: "record", action: "status" });
    for (const action of ["on", "off", "save", "discard"] as const) {
      expect(parseSessionInput(`/record ${action}`)).toEqual({ kind: "record", action });
    }
    expect(parseSessionInput("/record ON")).toEqual({ kind: "record", action: "on" });
    expect(parseSessionInput("/record later")).toEqual({ kind: "unknown", command: "/record later" });
  });

  it("recognises the support report command", () => {
    expect(parseSessionInput("/diagnostics")).toEqual({ kind: "diagnostics" });
    expect(parseSessionInput("/Diagnostic")).toEqual({ kind: "diagnostics" });
  });

  it("recognises compaction with an optional focus, and memory with an optional search", () => {
    expect(parseSessionInput("/compact")).toEqual({ kind: "compact" });
    expect(parseSessionInput("/compact keep the GPU decisions")).toEqual({
      kind: "compact",
      focus: "keep the GPU decisions",
    });
    expect(parseSessionInput("/memory")).toEqual({ kind: "memory" });
    expect(parseSessionInput("/memory sqlite")).toEqual({ kind: "memory", query: "sqlite" });
  });

  it("recognises the verbose toggle", () => {
    expect(parseSessionInput("/verbose")).toEqual({ kind: "toggle_verbose" });
    expect(parseSessionInput("/VERBOSE")).toEqual({ kind: "toggle_verbose" });
  });

  it("recognises the resume commands", () => {
    expect(parseSessionInput("/resume")).toEqual({ kind: "list_chats" });
    expect(parseSessionInput("/chats")).toEqual({ kind: "list_chats" });
    expect(parseSessionInput("/resume 2026-08-18T10-00-00-localharness.jsonl")).toEqual({
      kind: "resume_chat",
      id: "2026-08-18T10-00-00-localharness.jsonl",
    });
  });

  it("recognises workspace and chat controls", () => {
    expect(parseSessionInput("/new")).toEqual({ kind: "new_chat" });
    expect(parseSessionInput("/status")).toEqual({ kind: "show_status" });
    expect(parseSessionInput("/diff")).toEqual({ kind: "show_diff" });
    expect(parseSessionInput("/undo")).toEqual({ kind: "undo" });
    expect(parseSessionInput("/history parser")).toEqual({
      kind: "list_chats",
      query: "parser",
    });
  });

  it("recognises session permission modes", () => {
    expect(parseSessionInput("/permissions")).toEqual({ kind: "show_permissions" });
    expect(parseSessionInput("/permissions allow")).toEqual({
      kind: "set_permissions",
      mode: "allow",
    });
    expect(parseSessionInput("/permissions profile")).toEqual({
      kind: "set_permissions",
      mode: "profile",
    });
    expect(parseSessionInput("/permissions unsafe")).toEqual({
      kind: "unknown",
      command: "/permissions unsafe",
    });
  });

  it("takes /ssh block as the same choice as /ssh deny", () => {
    expect(parseSessionInput("/ssh block")).toEqual({ kind: "ssh", mode: "deny" });
    expect(parseSessionInput("/ssh deny")).toEqual({ kind: "ssh", mode: "deny" });
  });

  it("reads /mirror, and /remote as its alias", () => {
    expect(parseSessionInput("/mirror")).toEqual({ kind: "remote", action: "status" });
    expect(parseSessionInput("/mirror input off")).toEqual({ kind: "remote", action: "input", accept: false });
    expect(parseSessionInput("/mirror off now")).toEqual({ kind: "unknown", command: "/mirror off now" });
    expect(parseSessionInput("/remote on")).toEqual({ kind: "remote", action: "on" });
  });

  it("parses /remote without ever taking a token as an argument", () => {
    expect(parseSessionInput("/remote")).toEqual({ kind: "remote", action: "status" });
    expect(parseSessionInput("/remote status")).toEqual({ kind: "remote", action: "status" });
    expect(parseSessionInput("/remote off")).toEqual({ kind: "remote", action: "off" });
    expect(parseSessionInput("/remote on")).toEqual({ kind: "remote", action: "on" });
    expect(parseSessionInput("/remote on https://pi.local")).toEqual({
      kind: "remote",
      action: "on",
      hub: "https://pi.local",
    });
    expect(parseSessionInput("/remote on http://pi.local:8080 /home/me/pi.token")).toEqual({
      kind: "remote",
      action: "on",
      hub: "http://pi.local:8080",
      tokenFile: "/home/me/pi.token",
    });
    // A third word would be a token on the command line: refused, not run.
    expect(parseSessionInput("/remote on https://pi.local f tok")).toEqual({
      kind: "unknown",
      command: "/remote on https://pi.local f tok",
    });
    expect(parseSessionInput("/remote off now")).toEqual({
      kind: "unknown",
      command: "/remote off now",
    });
    expect(parseSessionInput("/remote inbox")).toEqual({ kind: "remote", action: "inbox" });
    expect(parseSessionInput("/remote inbox CLEAR")).toEqual({ kind: "remote", action: "inbox", clear: true });
    expect(parseSessionInput("/remote input on")).toEqual({ kind: "remote", action: "input", accept: true });
    expect(parseSessionInput("/remote input off")).toEqual({ kind: "remote", action: "input", accept: false });
    // Neither half of the viewer's text is an argument here: what a viewer has to
    // say arrives through the hub, and a token or a message typed here would end up
    // in the shell history.
    expect(parseSessionInput("/remote inbox hello")).toEqual({
      kind: "unknown",
      command: "/remote inbox hello",
    });
    expect(parseSessionInput("/remote input")).toEqual({ kind: "unknown", command: "/remote input" });
    expect(parseSessionInput("/remote input maybe")).toEqual({
      kind: "unknown",
      command: "/remote input maybe",
    });
    expect(parseSessionInput("/remote mirror")).toEqual({
      kind: "unknown",
      command: "/remote mirror",
    });
  });

  it("reports an unknown command instead of sending it to the model", () => {
    expect(parseSessionInput("/profle")).toEqual({
      kind: "unknown",
      command: "/profle",
    });
    expect(parseSessionInput("/advisor")).toEqual({
      kind: "unknown",
      command: "/advisor",
    });
  });
});

describe("resolveNamedTarget", () => {
  it("accepts an exact name and lists the options for a wrong one", () => {
    expect(resolveNamedTarget(PROFILES, "qwen-cloud", "long64k")).toEqual({
      ok: true,
      name: "qwen-cloud",
    });
    const target = resolveNamedTarget(PROFILES, "qwen", "long64k");
    expect(target.ok === false && target.reason).toMatch(
      /unknown profile "qwen".*long64k, qwen-cloud/,
    );
    expect(resolveNamedTarget(PROFILES, "long64k", "long64k")).toEqual({
      ok: false,
      reason: 'already on profile "long64k"',
    });
  });
});

describe("renderProfileList", () => {
  it("marks the active profile and names only the profiles", () => {
    // Each line used to carry the position and the served model too. Since 18
    // August the list gives the name and nothing else: those details were
    // already written in the user's config, and repeating them here made this
    // a second place to keep aligned.
    expect(renderProfileList(PROFILES, "qwen-cloud")).toBe(
      "  long64k\n* qwen-cloud",
    );
  });
});
