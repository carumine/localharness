import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBroker } from "../src/host/server.js";

/**
 * A fake stream that records what the broker writes to it and lets a test fire
 * the `close` the HTTP layer would fire when the socket goes away.
 */
function fakeClient() {
  const writes: string[] = [];
  const handlers = new Map<string, () => void>();
  let ended = false;
  const response = {
    write(chunk: string): boolean {
      writes.push(chunk);
      return true;
    },
    on(event: string, handler: () => void) {
      handlers.set(event, handler);
      return this;
    },
    end(): void {
      ended = true;
    },
  };
  return {
    response: response as unknown as ServerResponse,
    writes,
    get ended() {
      return ended;
    },
    close: () => handlers.get("close")?.(),
  };
}

const pings = (writes: readonly string[]): number =>
  writes.filter((chunk) => chunk.startsWith(":")).length;

describe("event broker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("opens a stream with the bootstrap snapshot", () => {
    const broker = new EventBroker();
    const client = fakeClient();
    broker.attach(client.response, { type: "bootstrap" });
    expect(client.writes[0]).toContain("retry: 1000");
    expect(client.writes[0]).toContain('"bootstrap"');
  });

  it("delivers initial notices after bootstrap once per page", () => {
    const broker = new EventBroker();
    const first = fakeClient();
    const second = fakeClient();
    const reconnect = fakeClient();
    const notice = { type: "notice", level: "warning", text: "retired settings" };
    broker.attach(first.response, { type: "bootstrap" }, { clientId: "page-0001" }, [notice]);
    broker.attach(second.response, { type: "bootstrap" }, { clientId: "page-0002" }, [notice]);
    broker.attach(reconnect.response, { type: "bootstrap" }, { clientId: "page-0001" }, [notice]);

    expect(first.writes[0]).toContain("bootstrap");
    expect(first.writes[1]).toContain("retired settings");
    expect(second.writes[1]).toContain("retired settings");
    expect(reconnect.writes).toHaveLength(1);
  });

  it("keeps writing to an idle stream", () => {
    // A silent stream is indistinguishable from a healthy one. Without a
    // heartbeat, a connection that died quietly — a laptop that slept, a
    // network that moved — leaves the page waiting on a socket nothing is
    // coming down, with no failure to reconnect from.
    const broker = new EventBroker();
    const client = fakeClient();
    broker.attach(client.response, { type: "bootstrap" });
    expect(pings(client.writes)).toBe(0);
    vi.advanceTimersByTime(61_000);
    expect(pings(client.writes)).toBe(3);
  });

  it("stops the heartbeat when the client goes away", () => {
    const broker = new EventBroker();
    const client = fakeClient();
    broker.attach(client.response, { type: "bootstrap" });
    client.close();
    vi.advanceTimersByTime(61_000);
    expect(pings(client.writes)).toBe(0);
    broker.publish({ type: "delta", text: "x" });
    expect(client.writes).toHaveLength(1);
  });

  it("stops the heartbeat when the broker is closed", () => {
    const broker = new EventBroker();
    const client = fakeClient();
    broker.attach(client.response, { type: "bootstrap" });
    broker.close();
    expect(client.ended).toBe(true);
    vi.advanceTimersByTime(61_000);
    expect(pings(client.writes)).toBe(0);
  });

  it("gives every attached client the same payload, with increasing ids", () => {
    const broker = new EventBroker();
    const first = fakeClient();
    const second = fakeClient();
    broker.attach(first.response, { type: "bootstrap" });
    broker.attach(second.response, { type: "bootstrap" });
    broker.publish({ type: "turn_started" });
    broker.publish({ type: "turn_done" });
    expect(first.writes.slice(1)).toEqual(second.writes.slice(1));
    expect(first.writes[1]).toContain("id: 1");
    expect(first.writes[2]).toContain("id: 2");
  });

  it("counts as active only the streams whose page is in view", () => {
    const broker = new EventBroker();
    const page = fakeClient();
    const phone = fakeClient();
    const vscode = fakeClient();
    broker.attach(page.response, { type: "bootstrap" }, { clientId: "page-0001", visible: true });
    broker.attach(phone.response, { type: "bootstrap" }, { clientId: "phone-001", visible: false });
    // A client that never reports — the VS Code remote mode — counts while connected.
    broker.attach(vscode.response, { type: "bootstrap" });
    expect(broker.clientCount).toBe(3);
    expect(broker.activeClientCount).toBe(2);
    expect(broker.setPresence("page-0001", false)).toBe(true);
    expect(broker.setPresence("unknown-1", true)).toBe(false);
    expect(broker.activeClientCount).toBe(1);
    vscode.close();
    expect(broker.activeClientCount).toBe(0);
    expect(broker.setPresence("phone-001", true)).toBe(true);
    expect(broker.activeClientCount).toBe(1);
  });
});
