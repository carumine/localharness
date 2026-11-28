/**
 * The web preview of a private consultation is approved once or not at all:
 * the coordinator turns any other answer, and a cancelled turn, into "do not send".
 */

import { describe, expect, it } from "vitest";
import { DecisionCoordinator } from "../src/host/decisions.js";

const preview = { id: "p1", detail: "the exact bytes", sha256: "ab".repeat(32), bytes: 15 };

describe("DecisionCoordinator.requestConsult", () => {
  it("publishes the whole preview and approves only allow_once", async () => {
    const published: unknown[] = [];
    const decisions = new DecisionCoordinator((message) => published.push(message));
    const pending = decisions.requestConsult(preview);
    expect(published[0]).toEqual({ type: "decision_requested", decision: { kind: "consult", ...preview } });
    expect(decisions.decide("p1", "allow_once")).toBe(true);
    await expect(pending).resolves.toBe(true);
  });

  it("does not take a consent for the session as approval", async () => {
    const decisions = new DecisionCoordinator(() => undefined);
    const pending = decisions.requestConsult(preview);
    decisions.decide("p1", "allow_session");
    await expect(pending).resolves.toBe(false);
  });

  it("refuses when the turn is cancelled", async () => {
    const decisions = new DecisionCoordinator(() => undefined);
    const pending = decisions.requestConsult(preview);
    decisions.cancelAll();
    await expect(pending).resolves.toBe(false);
  });
});
