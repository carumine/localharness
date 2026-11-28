/**
 * The editor's preview of a private consultation: the full request is shown
 * before the modal asks, and only an explicit send approves it.
 */

import { describe, expect, it } from "vitest";
import { editorConsultApproval, type ConsultPreviewUi } from "../src/chat/consultPreview.js";
import type { ConsultPreview } from "@localharness/tools-node";

const preview: ConsultPreview = {
  id: "11111111-2222-3333-4444-555555555555",
  profile: "work",
  dataClass: "client",
  recipient: { provider: "anthropic", model: "claude-opus-5-5", endpoint: "https://api.anthropic.com/v1/messages" },
  retention: "30 days (test)",
  text: "## Problem\nabstract\n\n## Question\nwhich?",
  body: '{"model":"claude-opus-5-5","max_tokens":16000,"system":"fixed","messages":[{"role":"user","content":"..."}]}',
  bytes: 104,
  sha256: "cd".repeat(32),
  scanner: { status: "clean", findings: {}, placeholders: 0 },
};

function ui(answer: boolean) {
  const order: string[] = [];
  let shown = "";
  const fake: ConsultPreviewUi = {
    show: async (id, text) => {
      order.push(`show:${id}`);
      shown = text;
    },
    ask: async (message, detail) => {
      order.push("ask");
      expect(message).toContain("104 bytes");
      expect(detail).toContain("cd".repeat(32));
      return answer;
    },
  };
  return { fake, order, shown: () => shown };
}

describe("editorConsultApproval", () => {
  it("shows the whole request before asking, and approves on send", async () => {
    const { fake, order, shown } = ui(true);
    await expect(editorConsultApproval(fake)(preview)).resolves.toEqual({ approved: true, surface: "vscode" });
    expect(order).toEqual([`show:${preview.id}`, "ask"]);
    expect(shown()).toContain(preview.body);
    expect(shown()).toContain(preview.sha256);
    expect(shown()).toContain("30 days (test)");
  });

  it("refuses when the modal is dismissed", async () => {
    const { fake } = ui(false);
    await expect(editorConsultApproval(fake)(preview)).resolves.toEqual({ approved: false, surface: "vscode" });
  });
});
