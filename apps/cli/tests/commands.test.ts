import { describe, expect, it } from "vitest";
import {
  parseSessionInput,
  renderProfileList,
  resolveNamedTarget,
  type ProfileChoice,
} from "../src/chat/commands.js";

const PROFILES: ProfileChoice[] = [
  { name: "default", model: "local-model", location: "local" },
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
    expect(resolveNamedTarget(PROFILES, "qwen-cloud", "default")).toEqual({
      ok: true,
      name: "qwen-cloud",
    });
    const target = resolveNamedTarget(PROFILES, "qwen", "default");
    expect(target.ok === false && target.reason).toMatch(
      /unknown profile "qwen".*default, qwen-cloud/,
    );
    expect(resolveNamedTarget(PROFILES, "default", "default")).toEqual({
      ok: false,
      reason: 'already on profile "default"',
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
      "  default\n* qwen-cloud",
    );
  });
});
