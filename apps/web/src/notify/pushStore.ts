/**
 * The host's push state on disk: its VAPID key pair and the subscriptions the
 * pages registered.
 *
 * Both are local data under `~/.localharness/web-push/` (or the key wherever
 * `--vapid-key-file` puts it), written whole to a temporary file and renamed,
 * mode 0600 in a 0700 directory. The key is created the first time a page asks
 * for it, not at every start, so a host nobody enables notifications on keeps
 * no push files at all. A key file another account can read is refused, as the
 * token file is: whoever holds the private key can push to every subscribed
 * device in the host's name.
 *
 * A subscription is an endpoint URL at a push service plus the browser's
 * public key and secret. None of it is a credential for this host; it is what
 * lets this host — and only a holder of the VAPID key — reach that browser.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  base64urlDecode,
  checkVapidKeys,
  generateVapidKeys,
  type PushSubscriptionData,
  type VapidKeys,
} from "./webPush.js";

/** Enough for every phone, laptop and browser one person owns, and a bound on the file. */
export const MAX_SUBSCRIPTIONS = 20;
const MAX_ENDPOINT_CHARS = 2048;
const MAX_LABEL_CHARS = 80;

export interface StoredSubscription extends PushSubscriptionData {
  /** A short hash of the endpoint: what the page names when it revokes one. */
  id: string;
  /** What the page said it was ("iPhone · Safari"); never trusted, only shown. */
  label: string;
  createdAt: string;
}

/** What the page sees of a subscription: never the endpoint's path or the keys. */
export interface SubscriptionSummary {
  id: string;
  label: string;
  createdAt: string;
  /** The push service's host name, e.g. web.push.apple.com. */
  service: string;
}

export class PushStoreError extends Error {
  /** Set when the error is about what the page sent, and its message is fit to show there. */
  statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "PushStoreError";
    if (statusCode !== undefined) this.statusCode = statusCode;
  }
}

/** A subscription the page got wrong: its reason goes back to the page as a 400. */
function invalid(message: string): PushStoreError {
  return new PushStoreError(message, 400);
}

export function defaultPushDirectory(): string {
  return join(homedir(), ".localharness", "web-push");
}

export function subscriptionId(endpoint: string): string {
  return createHash("sha256").update(endpoint, "utf8").digest("base64url").slice(0, 16);
}

/** The push services of the supported browsers: Safari, Chrome, Firefox, Edge. */
const PUSH_SERVICE_HOSTS = /(?:^|\.)(?:push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/u;

/**
 * Check what a page posted as a subscription; throws `PushStoreError` with a
 * reason fit for the page.
 *
 * Push services are public HTTPS endpoints, so anything else is refused:
 * `allowHttp` exists for the loopback fake push service of the tests.
 */
export function validateSubscription(
  value: unknown,
  options: { allowHttp?: boolean } = {},
): PushSubscriptionData {
  const candidate = value as Partial<PushSubscriptionData> | undefined;
  if (!candidate || typeof candidate !== "object" || typeof candidate.endpoint !== "string") {
    throw invalid("subscription.endpoint must be a string");
  }
  if (candidate.endpoint.length > MAX_ENDPOINT_CHARS) throw invalid("subscription.endpoint is too long");
  let url: URL;
  try {
    url = new URL(candidate.endpoint);
  } catch {
    throw invalid("subscription.endpoint is not a URL");
  }
  if (url.protocol !== "https:" && !(options.allowHttp && url.protocol === "http:")) {
    throw invalid("subscription.endpoint must be an https URL");
  }
  if (url.username || url.password) throw invalid("subscription.endpoint must not carry credentials");
  // Only the push services of the supported browsers: an endpoint is an URL the
  // host will POST to, and a LAN, loopback or tailnet address is not one.
  if (!options.allowHttp && (url.port !== "" || !PUSH_SERVICE_HOSTS.test(url.hostname))) {
    throw invalid("subscription.endpoint is not a known push service");
  }
  const keys = candidate.keys;
  if (!keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    throw invalid("subscription.keys must hold p256dh and auth");
  }
  const p256dh = base64urlDecode(keys.p256dh);
  if (p256dh.length !== 65 || p256dh[0] !== 0x04) throw invalid("subscription.keys.p256dh is not a P-256 key");
  if (base64urlDecode(keys.auth).length !== 16) throw invalid("subscription.keys.auth is not 16 bytes");
  return { endpoint: candidate.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function cleanLabel(value: unknown): string {
  if (typeof value !== "string") return "browser";
  // Control characters become spaces: the label is shown in a list, never interpreted.
  const label = Array.from(value, (character) => {
    const code = character.codePointAt(0)!;
    return code < 0x20 || code === 0x7f ? " " : character;
  }).join("").replace(/\s+/gu, " ").trim();
  return label.slice(0, MAX_LABEL_CHARS) || "browser";
}

/** Write a private file whole: a crash leaves the old one or the new one, never half of either. */
async function writePrivate(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

async function readPrivateJson(path: string, what: string): Promise<unknown | undefined> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PushStoreError(`${what} ${path} cannot be read`);
  }
  if (!info.isFile()) throw new PushStoreError(`${what} ${path} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new PushStoreError(`${what} ${path} is accessible to other users; run chmod 600 on it`);
  }
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new PushStoreError(`${what} ${path} is not valid JSON`);
  }
}

export interface PushStoreOptions {
  /** Directory of the subscriptions file, and of the key unless `vapidKeyFile` says otherwise. */
  directory?: string;
  /** `--vapid-key-file`: where the key pair lives. */
  vapidKeyFile?: string;
  allowHttp?: boolean;
}

export class PushStore {
  readonly vapidKeyFile: string;
  private readonly subscriptionsFile: string;
  private readonly allowHttp: boolean;
  private cachedKeys: VapidKeys | undefined;
  private keysLoading: Promise<VapidKeys> | undefined;
  private cachedSubscriptions: StoredSubscription[] | undefined;
  /** Every change goes through this chain, so two posts cannot interleave a read and a write. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PushStoreOptions = {}) {
    const directory = options.directory ?? defaultPushDirectory();
    this.vapidKeyFile = options.vapidKeyFile ?? join(directory, "vapid.json");
    this.subscriptionsFile = join(directory, "subscriptions.json");
    this.allowHttp = options.allowHttp ?? false;
  }

  /** The key pair, read from disk or created there on first use. */
  keys(): Promise<VapidKeys> {
    if (this.cachedKeys) return Promise.resolve(this.cachedKeys);
    this.keysLoading ??= this.loadKeys().finally(() => {
      this.keysLoading = undefined;
    });
    return this.keysLoading;
  }

  private async loadKeys(): Promise<VapidKeys> {
    const stored = (await readPrivateJson(this.vapidKeyFile, "--vapid-key-file")) as Partial<VapidKeys> | undefined;
    let keys: VapidKeys;
    if (stored === undefined) {
      keys = generateVapidKeys();
      await writePrivate(this.vapidKeyFile, `${JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey }, null, 2)}\n`);
    } else {
      if (typeof stored.publicKey !== "string" || typeof stored.privateKey !== "string") {
        throw new PushStoreError(`--vapid-key-file ${this.vapidKeyFile} must hold publicKey and privateKey`);
      }
      keys = { publicKey: stored.publicKey, privateKey: stored.privateKey };
      try {
        checkVapidKeys(keys);
      } catch (cause) {
        throw new PushStoreError(`--vapid-key-file ${this.vapidKeyFile}: ${(cause as Error).message}`);
      }
    }
    this.cachedKeys = keys;
    return keys;
  }

  private async load(): Promise<StoredSubscription[]> {
    if (this.cachedSubscriptions) return this.cachedSubscriptions;
    const stored = (await readPrivateJson(this.subscriptionsFile, "the subscriptions file")) as
      | { subscriptions?: unknown[] }
      | undefined;
    const list: StoredSubscription[] = [];
    for (const entry of stored?.subscriptions ?? []) {
      try {
        const valid = validateSubscription(entry, { allowHttp: this.allowHttp });
        const record = entry as Partial<StoredSubscription>;
        list.push({
          ...valid,
          id: subscriptionId(valid.endpoint),
          label: cleanLabel(record.label),
          createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
        });
      } catch {
        // A damaged entry is dropped rather than poisoning the others.
      }
    }
    this.cachedSubscriptions = list;
    return list;
  }

  private async save(list: StoredSubscription[]): Promise<void> {
    await writePrivate(this.subscriptionsFile, `${JSON.stringify({ version: 1, subscriptions: list }, null, 2)}\n`);
    this.cachedSubscriptions = list;
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Every stored subscription, for sending. */
  all(): Promise<StoredSubscription[]> {
    return this.serialized(async () => [...(await this.load())]);
  }

  async list(): Promise<SubscriptionSummary[]> {
    return (await this.all()).map((entry) => ({
      id: entry.id,
      label: entry.label,
      createdAt: entry.createdAt,
      service: new URL(entry.endpoint).hostname,
    }));
  }

  /** Add or refresh one subscription; the same endpoint posted twice is one entry. */
  add(value: unknown, label: unknown): Promise<SubscriptionSummary> {
    const subscription = validateSubscription(value, { allowHttp: this.allowHttp });
    return this.serialized(async () => {
      const list = await this.load();
      const id = subscriptionId(subscription.endpoint);
      const previous = list.find((entry) => entry.id === id);
      const others = list.filter((entry) => entry.id !== id);
      if (!previous && others.length >= MAX_SUBSCRIPTIONS) {
        throw new PushStoreError(`at most ${MAX_SUBSCRIPTIONS} devices can receive notifications; revoke one first`, 409);
      }
      const record: StoredSubscription = {
        ...subscription,
        id,
        label: cleanLabel(label),
        createdAt: previous?.createdAt ?? new Date().toISOString(),
      };
      await this.save([...others, record]);
      return { id, label: record.label, createdAt: record.createdAt, service: new URL(record.endpoint).hostname };
    });
  }

  /** Remove by id or by endpoint; false when nothing matched. */
  remove(idOrEndpoint: string): Promise<boolean> {
    return this.serialized(async () => {
      const list = await this.load();
      const id = idOrEndpoint.includes("/") ? subscriptionId(idOrEndpoint) : idOrEndpoint;
      const kept = list.filter((entry) => entry.id !== id);
      if (kept.length === list.length) return false;
      await this.save(kept);
      return true;
    });
  }
}
