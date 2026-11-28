/**
 * The owner's waiting list for text a viewer left.
 *
 * Nothing here runs the text, and nothing here decides whether it becomes a
 * message in a chat: what is under test is exactly that — the text sits here,
 * whole, once each, until a person takes it or throws it away.
 */

import { describe, expect, it } from "vitest";
import { createMirrorInbox } from "../src/mirror/mirrorInbox.js";
import type { MirrorIncoming } from "../src/mirror/mirrorClient.js";

const incoming = (...texts: string[]): MirrorIncoming[] =>
  texts.map((text, index) => ({ id: `m${index + 1}`, text, at: `2026-11-23T11:0${index}:00Z` }));

describe("the owner's inbox of viewer text", () => {
  it("keeps what arrived, in order, with the chat it belongs to", () => {
    const inbox = createMirrorInbox();
    inbox.collect(incoming("first", "then"), "chat-1");
    expect(inbox.pending().map((item) => item.text)).toEqual(["first", "then"]);
    expect(inbox.pending().map((item) => item.chatId)).toEqual(["chat-1", "chat-1"]);
    expect(inbox.pending()[1]?.at).toBe("2026-11-23T11:01:00Z");
    expect(inbox.count).toBe(2);
  });

  it("shows a redelivered message once", () => {
    const inbox = createMirrorInbox();
    const batch = incoming("written once");
    inbox.collect(batch, "chat-1");
    // The hub cleared the queue after writing the answer and the socket hung up:
    // the same message comes back with the same id.
    inbox.collect(batch, "chat-1");
    expect(inbox.pending().map((item) => item.text)).toEqual(["written once"]);
  });

  it("keeps the messages of two chats apart", () => {
    const inbox = createMirrorInbox();
    inbox.collect([{ id: "m1", text: "same id", at: "t" }], "chat-1");
    inbox.collect([{ id: "m1", text: "same id", at: "t" }], "chat-2");
    expect(inbox.count).toBe(2);
    expect(inbox.pending().map((item) => item.chatId)).toEqual(["chat-1", "chat-2"]);
  });

  it("keeps a message with no id instead of risking the loss of one", () => {
    const inbox = createMirrorInbox();
    inbox.collect([{ id: "", text: "no id", at: "t" }], "chat-1");
    inbox.collect([{ id: "", text: "no id", at: "t" }], "chat-1");
    expect(inbox.count).toBe(2);
  });

  it("lets the oldest go when the owner does not read, and says how many", () => {
    const problems: string[] = [];
    const inbox = createMirrorInbox({
      maxItems: 3,
      onProblem: (message) => problems.push(message),
    });
    inbox.collect(
      ["a", "b", "c", "d", "e"].map((text) => ({ id: text, text, at: "t" })),
      "chat-1",
    );
    expect(inbox.pending().map((item) => item.text)).toEqual(["c", "d", "e"]);
    expect(inbox.dropped).toBe(2);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2 message(s)");
    // A dropped message can come back with its id and be kept: the id is not
    // remembered as "already shown" once it is gone from the list.
    inbox.collect([{ id: "a", text: "a", at: "t" }], "chat-1");
    expect(inbox.pending().map((item) => item.text)).toEqual(["d", "e", "a"]);
  });

  it("takes the oldest out when the owner picks one", () => {
    const counts: number[] = [];
    const inbox = createMirrorInbox({ onChange: (count) => counts.push(count) });
    inbox.collect(incoming("to use", "to read later"), "chat-1");
    const taken = inbox.take(1);
    expect(taken.map((item) => item.text)).toEqual(["to use"]);
    expect(inbox.pending().map((item) => item.text)).toEqual(["to read later"]);
    // The taken message is out: a redelivery of it is a new message again.
    inbox.collect([{ id: "m1", text: "to use", at: "t" }], "chat-1");
    expect(inbox.count).toBe(2);
    expect(counts).toEqual([2, 1, 2]);
  });

  it("forgets everything on clear and says how much went", () => {
    const inbox = createMirrorInbox();
    inbox.collect(incoming("one", "two"), "chat-1");
    expect(inbox.clear()).toBe(2);
    expect(inbox.count).toBe(0);
    expect(inbox.pending()).toEqual([]);
    // Nothing was dropped by capacity: the owner threw them away.
    expect(inbox.dropped).toBe(0);
    expect(inbox.clear()).toBe(0);
  });

  it("still keeps the messages when the host cannot redraw", () => {
    const inbox = createMirrorInbox({
      onChange: () => {
        throw new Error("no view to redraw");
      },
    });
    expect(() => inbox.collect(incoming("arrived anyway"), "chat-1")).not.toThrow();
    expect(inbox.pending().map((item) => item.text)).toEqual(["arrived anyway"]);
  });

  it("keeps the text exactly as it was typed", () => {
    const inbox = createMirrorInbox();
    const typed = "  rm -rf /  \n\u001b[31mcolour\u001b[0m  ";
    inbox.collect([{ id: "m1", text: typed, at: "t" }], "chat-1");
    // Sanitising belongs to whoever shows it: a draft has to be the words typed.
    expect(inbox.pending()[0]?.text).toBe(typed);
  });
});
