/**
 * @file mention expansion: attach real files, skip everything else, never
 * read outside the workspace.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandFileMentions, expandMcpMentions } from "../src/chat/mentions.js";

async function makeWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-cli-"));
}

describe("expandFileMentions", () => {
  it("attaches mentioned files as fenced blocks", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "notes.md"), "remember this", "utf8");

    const result = await expandFileMentions("summarize @notes.md please", ws);
    expect(result.attached).toEqual(["notes.md"]);
    expect(result.skipped).toEqual([]);
    expect(result.text).toContain("summarize @notes.md please");
    expect(result.text).toContain("[file: notes.md]");
    expect(result.text).toContain("remember this");
  });

  it("strips trailing punctuation from the mention", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "readme.md"), "hello", "utf8");
    const result = await expandFileMentions("look at @readme.md.", ws);
    expect(result.attached).toEqual(["readme.md"]);
  });

  it("attaches picker-generated braced paths containing spaces", async () => {
    const ws = await makeWorkspace();
    await mkdir(join(ws, "my docs"));
    await writeFile(join(ws, "my docs", "notes.md"), "picked", "utf8");

    const result = await expandFileMentions(
      "summarize @{my docs/notes.md}",
      ws,
    );

    expect(result.attached).toEqual(["my docs/notes.md"]);
    expect(result.text).toContain("[file: my docs/notes.md]");
    expect(result.text).toContain("picked");
  });

  it("skips directories, missing files and workspace escapes", async () => {
    const ws = await makeWorkspace();
    await mkdir(join(ws, "src"));
    const result = await expandFileMentions(
      "check @src and @ghost.txt and @../secrets.txt",
      ws,
    );
    expect(result.attached).toEqual([]);
    expect(result.skipped).toEqual(["src", "ghost.txt", "../secrets.txt"]);
    // Text is unchanged when nothing could be attached.
    expect(result.text).toBe("check @src and @ghost.txt and @../secrets.txt");
  });

  it("does not treat email addresses as mentions", async () => {
    const ws = await makeWorkspace();
    const result = await expandFileMentions("mail me at foo@bar.com", ws);
    expect(result.attached).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it("attaches each file once even if mentioned twice", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "a.txt"), "aaa", "utf8");
    const result = await expandFileMentions("@a.txt and again @a.txt", ws);
    expect(result.attached).toEqual(["a.txt"]);
  });

  it("skips files beyond the per-file byte cap instead of flooding context", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "big.log"), "x".repeat(256 * 1024 + 1), "utf8");
    const result = await expandFileMentions("see @big.log", ws);
    expect(result.attached).toEqual([]);
    expect(result.skipped).toEqual(["big.log"]);
    expect(result.text).toBe("see @big.log");
  });

  it("uses a fence longer than any backtick run in the content", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "doc.md"), "before\n```\ninner fence\n```\nafter", "utf8");
    const result = await expandFileMentions("@doc.md", ws);
    expect(result.attached).toEqual(["doc.md"]);
    // The wrapping fence must be at least 4 backticks so the inner ``` stays inert.
    expect(result.text).toContain("[file: doc.md]\n````\n");
    expect(result.text.endsWith("````")).toBe(true);
  });

  it("caps the number of attachments per message and reports the rest as skipped", async () => {
    const ws = await makeWorkspace();
    const names: string[] = [];
    for (let index = 0; index < 18; index += 1) {
      const name = `f${String(index).padStart(2, "0")}.txt`;
      await writeFile(join(ws, name), `content ${index}`, "utf8");
      names.push(name);
    }
    const message = names.map((name) => `@${name}`).join(" ");
    const result = await expandFileMentions(message, ws);
    expect(result.attached).toHaveLength(16);
    expect(result.skipped).toEqual(names.slice(16));
  });
});

describe("expandFileMentions images", () => {
  it("attaches a mentioned image as a data URL, not as a fenced block", async () => {
    const ws = await makeWorkspace();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(join(ws, "shot.png"), pngBytes);

    const result = await expandFileMentions("what is wrong in @shot.png ?", ws);
    expect(result.attached).toEqual(["shot.png"]);
    expect(result.images).toEqual([
      {
        path: "shot.png",
        dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
      },
    ]);
    // The prose is untouched: no base64 dumped into the text channel.
    expect(result.text).toBe("what is wrong in @shot.png ?");
  });

  it("maps jpeg extensions and leaves unsupported webp to the text path", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "photo.JPG"), Buffer.from([0xff, 0xd8, 0xff]));
    await writeFile(join(ws, "anim.webp"), Buffer.from([0x52, 0x49, 0x46, 0x00]));

    const result = await expandFileMentions("@photo.JPG @anim.webp", ws);
    expect(result.images.map((image) => image.path)).toEqual(["photo.JPG"]);
    expect(result.images[0]!.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    // webp is not decodable by llama.cpp's loader; it falls through to the
    // text reader, which skips it as binary.
    expect(result.skipped).toContain("anim.webp");
  });

  it("skips oversized images and enforces the per-message image cap", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "huge.png"), Buffer.alloc(4 * 1024 * 1024 + 1));
    const names: string[] = [];
    for (let i = 0; i < 17; i++) {
      const name = `s${String(i).padStart(2, "0")}.png`;
      await writeFile(join(ws, name), Buffer.from([0x89, i]));
      names.push(name);
    }

    const oversized = await expandFileMentions("@huge.png", ws);
    expect(oversized.images).toEqual([]);
    expect(oversized.skipped).toEqual(["huge.png"]);

    const capped = await expandFileMentions(
      names.map((name) => `@${name}`).join(" "),
      ws,
    );
    expect(capped.images.map((image) => image.path)).toEqual(names.slice(0, 16));
    expect(capped.skipped).toEqual(names.slice(16));
  });
});

describe("expandMcpMentions", () => {
  const reader = {
    calls: [] as Array<[string, string]>,
    async readResource(server: string, uri: string) {
      this.calls.push([server, uri]);
      if (uri === "mem://ok") return { text: "resource body", truncated: false };
      throw new Error(`resource not found: ${uri}`);
    },
  };

  it("attaches readable resources as fenced blocks and reports failures", async () => {
    reader.calls = [];
    const result = await expandMcpMentions(
      "compare @mcp:fixture:mem://ok with @mcp:fixture:mem://missing.",
      reader,
    );
    expect(result.attached).toEqual(["fixture:mem://ok"]);
    expect(result.blocks[0]).toContain("[mcp resource fixture: mem://ok]");
    expect(result.blocks[0]).toContain("resource body");
    expect(result.skipped).toEqual([
      "fixture:mem://missing — resource not found: mem://missing",
    ]);
    // Trailing punctuation is prose: the failing uri was queried without it.
    expect(reader.calls).toEqual([
      ["fixture", "mem://ok"],
      ["fixture", "mem://missing"],
    ]);
  });

  it("expands each distinct mention once and never scans attachments", async () => {
    reader.calls = [];
    const result = await expandMcpMentions(
      "@mcp:a:mem://ok twice @mcp:a:mem://ok",
      reader,
    );
    expect(result.attached).toEqual(["a:mem://ok"]);
    expect(reader.calls).toHaveLength(1);
  });

  it("leaves @mcp tokens out of the file-mention skip report", async () => {
    const ws = await makeWorkspace();
    const result = await expandFileMentions(
      "read @mcp:fixture:mem://ok now",
      ws,
    );
    expect(result.attached).toEqual([]);
    expect(result.skipped).toEqual([]);
  });
});
