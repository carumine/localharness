/**
 * Phone notifications: a short "look at the chat" when nobody is looking.
 *
 * The notifier listens to the same messages the pages receive and reacts to
 * four of them — a turn that finished, that stopped, that failed, and a tool
 * call waiting for approval — but only when no client is active, and never
 * more often than the rate limit allows. What it sends is a kind and the
 * profile name. No text of the conversation leaves the host this way: not the
 * question, not the answer, not the tool being approved.
 *
 * "No client is active" is the broker's view: no open event stream whose page
 * is visible (Page Visibility API). A tab left open in the background, a
 * locked phone and a closed browser all count as nobody; a client that never
 * reports visibility (the VS Code remote mode) counts as somebody for as long
 * as it is connected.
 *
 * Channels are independent: Web Push to every subscribed browser, and an
 * optional webhook in the style of ntfy. A failing channel is logged, by
 * status and never by content, and does not stop the other.
 */
import type { PushStore } from "./pushStore.js";
import { buildPushRequest, type VapidKeys } from "./webPush.js";

export type NotificationKind = "finished" | "approval" | "error" | "stopped" | "test";

export interface HostNotification {
  kind: NotificationKind;
  profile: string;
}

export interface NotificationChannel {
  readonly name: string;
  /** Resolves with how many deliveries were accepted and how many failed. */
  send(notification: HostNotification): Promise<{ delivered: number; failed: number }>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
type Log = (line: string) => void;

const defaultLog: Log = (line) => process.stderr.write(`${line}\n`);

/** The words of a notification where the device cannot choose them: the webhook. */
const WEBHOOK_TEXT: Record<NotificationKind, string> = {
  finished: "LocalHarness: turn finished",
  approval: "LocalHarness: approval requested",
  error: "LocalHarness: turn ended with an error",
  stopped: "LocalHarness: turn stopped",
  test: "LocalHarness: test notification",
};

export function notificationText(notification: HostNotification): string {
  return `${WEBHOOK_TEXT[notification.kind]} (${notification.profile})`;
}

/**
 * At most one notification of a kind every `gapMs`, and at most `max` of any
 * kind in a sliding `windowMs`. A refused notification is dropped, not queued:
 * a burst means the chat is already worth looking at, and one message says so.
 */
export class NotificationRateLimiter {
  private readonly lastByKind = new Map<NotificationKind, number>();
  private readonly sent: number[] = [];

  constructor(
    private readonly options: { gapMs: number; windowMs: number; max: number; now?: () => number } = {
      gapMs: 30_000,
      windowMs: 10 * 60_000,
      max: 6,
    },
  ) {}

  allow(kind: NotificationKind): boolean {
    const now = (this.options.now ?? Date.now)();
    while (this.sent.length > 0 && now - this.sent[0]! >= this.options.windowMs) this.sent.shift();
    const last = this.lastByKind.get(kind);
    if (last !== undefined && now - last < this.options.gapMs) return false;
    if (this.sent.length >= this.options.max) return false;
    this.lastByKind.set(kind, now);
    this.sent.push(now);
    return true;
  }
}

/** A push service's reason for refusing, trimmed: never a body of ours, only its status line. */
async function refusal(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).replace(/\s+/gu, " ").trim().slice(0, 120);
  return text ? `${response.status} ${text}` : String(response.status);
}

export interface WebPushChannelOptions {
  /** The VAPID `sub` claim: a `mailto:` or `https:` contact for the push service. */
  subject: string;
  ttlSeconds?: number;
  fetch?: FetchLike;
  log?: Log;
  timeoutMs?: number;
}

/** Web Push to every subscription in the store; 404 and 410 remove the subscription. */
export class WebPushChannel implements NotificationChannel {
  readonly name = "web push";
  private readonly fetch: FetchLike;
  private readonly log: Log;

  constructor(
    private readonly store: PushStore,
    private readonly options: WebPushChannelOptions,
  ) {
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.log = options.log ?? defaultLog;
  }

  async send(notification: HostNotification): Promise<{ delivered: number; failed: number }> {
    const subscriptions = await this.store.all();
    if (subscriptions.length === 0) return { delivered: 0, failed: 0 };
    const keys: VapidKeys = await this.store.keys();
    const payload = JSON.stringify({ v: 1, kind: notification.kind, profile: notification.profile });
    let delivered = 0;
    let failed = 0;
    await Promise.all(
      subscriptions.map(async (subscription) => {
        const service = new URL(subscription.endpoint).hostname;
        try {
          const request = buildPushRequest(subscription, payload, keys, {
            subject: this.options.subject,
            ttlSeconds: this.options.ttlSeconds ?? 900,
            urgency: notification.kind === "approval" ? "high" : "normal",
            topic: notification.kind === "approval" ? "approval" : "turn",
          });
          const response = await this.fetch(request.endpoint, {
            method: "POST",
            headers: request.headers,
            body: new Uint8Array(request.body),
            redirect: "error",
            signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
          });
          if (response.ok) {
            delivered += 1;
            await response.body?.cancel().catch(() => undefined);
            return;
          }
          failed += 1;
          if (response.status === 404 || response.status === 410) {
            // The browser unsubscribed or the subscription expired: it will
            // never be deliverable again, so it stops being tried.
            await this.store.remove(subscription.id);
            this.log(`Web Push: subscription "${subscription.label}" at ${service} has expired and was removed`);
            await response.body?.cancel().catch(() => undefined);
            return;
          }
          this.log(`Web Push to ${service} refused: ${await refusal(response)}`);
        } catch (cause) {
          failed += 1;
          this.log(`Web Push to ${service} failed: ${(cause as Error).message}`);
        }
      }),
    );
    return { delivered, failed };
  }
}

/**
 * `--notify-webhook`: one POST per notification, in the shape ntfy reads —
 * the text as a plain body, a `Title` and a `Priority` header. Any server that
 * accepts a POST will do; nothing but the minimal text is sent.
 */
export class WebhookChannel implements NotificationChannel {
  readonly name = "webhook";
  private readonly fetch: FetchLike;
  private readonly log: Log;
  private readonly timeoutMs: number;

  constructor(
    private readonly url: string,
    options: { fetch?: FetchLike; log?: Log; timeoutMs?: number } = {},
  ) {
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.log = options.log ?? defaultLog;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async send(notification: HostNotification): Promise<{ delivered: number; failed: number }> {
    const host = new URL(this.url).host;
    try {
      const response = await this.fetch(this.url, {
        method: "POST",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          title: "LocalHarness",
          priority: notification.kind === "approval" || notification.kind === "error" ? "high" : "default",
          tags: notification.kind === "approval" ? "question" : notification.kind === "error" ? "warning" : "robot",
        },
        body: notificationText(notification),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return { delivered: 1, failed: 0 };
      this.log(`Notification webhook at ${host} answered ${response.status}`);
    } catch (cause) {
      this.log(`Notification webhook at ${host} failed: ${(cause as Error).message}`);
    }
    return { delivered: 0, failed: 1 };
  }
}

export interface HostNotifierOptions {
  channels: NotificationChannel[];
  /** True when no client is looking at the chat. */
  isIdle: () => boolean;
  /** The profile name the notification carries. */
  profile: () => string;
  limiter?: NotificationRateLimiter;
  log?: Log;
}

/** Watches the published messages and decides when a notification goes out. */
export class HostNotifier {
  private readonly limiter: NotificationRateLimiter;
  private readonly log: Log;
  private turnFailed = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(private readonly options: HostNotifierOptions) {
    this.limiter = options.limiter ?? new NotificationRateLimiter();
    this.log = options.log ?? defaultLog;
  }

  /** Feed it every message the host publishes; it picks the four it cares about. */
  observe(message: unknown): void {
    const record = message as { type?: unknown; level?: unknown; outcome?: unknown } | undefined;
    switch (record?.type) {
      case "turn_started":
        this.turnFailed = false;
        break;
      case "notice":
        if (record.level === "error") this.turnFailed = true;
        break;
      case "decision_requested":
        this.notify("approval");
        break;
      case "turn_done": {
        const kind: NotificationKind =
          record.outcome === "failed" || this.turnFailed ? "error" : record.outcome === "stopped" ? "stopped" : "finished";
        this.turnFailed = false;
        this.notify(kind);
        break;
      }
    }
  }

  /** "Send a test" from the page: every channel, regardless of presence and of the rate limit. */
  async test(): Promise<{ delivered: number; failed: number }> {
    const results = await Promise.all(
      this.options.channels.map((channel) => this.sendVia(channel, { kind: "test", profile: this.options.profile() })),
    );
    return results.reduce(
      (total, result) => ({ delivered: total.delivered + result.delivered, failed: total.failed + result.failed }),
      { delivered: 0, failed: 0 },
    );
  }

  /** Wait for the notifications already on their way; for tests and for shutdown. */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  private notify(kind: NotificationKind): void {
    if (this.options.channels.length === 0 || !this.options.isIdle()) return;
    if (!this.limiter.allow(kind)) return;
    const notification = { kind, profile: this.options.profile() };
    for (const channel of this.options.channels) {
      const sending = this.sendVia(channel, notification);
      this.inFlight.add(sending);
      void sending.finally(() => this.inFlight.delete(sending));
    }
  }

  private async sendVia(
    channel: NotificationChannel,
    notification: HostNotification,
  ): Promise<{ delivered: number; failed: number }> {
    try {
      return await channel.send(notification);
    } catch (cause) {
      this.log(`Notification via ${channel.name} failed: ${(cause as Error).message}`);
      return { delivered: 0, failed: 1 };
    }
  }
}
