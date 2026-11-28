import { describe, expect, it } from "vitest";
import type { ToolCallRequest } from "@localharness/protocol";
import { ApprovalCoordinator } from "../src/chat/approval.js";

const request: ToolCallRequest = {
  callId: "call-1",
  name: "run_command",
  arguments: { command: "npm test" },
};

describe("ApprovalCoordinator", () => {
  it("posts one correlated request and resolves the selected scope", async () => {
    const posted: unknown[] = [];
    const approvals = new ApprovalCoordinator((message) => posted.push(message));
    const pending = approvals.request(request, "Command:\nnpm test");

    expect(posted).toEqual([
      {
        type: "approval_requested",
        approvalId: "call-1",
        tool: "run_command",
        detail: "Command:\nnpm test",
      },
    ]);

    approvals.decide("call-1", "allow_chat");
    await expect(pending).resolves.toBe("allow_chat");
  });

  it("fails every unanswered request closed", async () => {
    const approvals = new ApprovalCoordinator(() => undefined);
    const pending = approvals.request(request, "Command:\nnpm test");
    approvals.cancelAll();
    await expect(pending).resolves.toBe("deny");
  });

});
