/**
 * The push store and the notifier, in the shape the HTTP routes ask for.
 *
 * A failure that is the page's fault (a malformed subscription, too many
 * devices) carries a status code and its message goes back to the page. Any
 * other failure — a key file another user can read, a disk that refuses the
 * write — reaches the page only as a 500, and is said in full here, on the
 * host's console, where the person who can fix it reads.
 */
import type { WebNotificationRoutes } from "../host/server.js";
import type { HostNotifier } from "./notifier.js";
import type { PushStore } from "./pushStore.js";

export function notificationRoutes(
  store: PushStore,
  notifier: HostNotifier,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): WebNotificationRoutes {
  const logged = async <T>(what: string, task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } catch (cause) {
      if ((cause as { statusCode?: number }).statusCode === undefined) {
        log(`Notifications: ${what} failed: ${(cause as Error).message}`);
      }
      throw cause;
    }
  };
  return {
    publicKey: () => logged("reading the VAPID key", async () => (await store.keys()).publicKey),
    list: () => logged("reading the subscriptions", () => store.list()),
    subscribe: (subscription, label) => logged("saving a subscription", () => store.add(subscription, label)),
    unsubscribe: (target) => logged("removing a subscription", () => store.remove(target)),
    test: () => notifier.test(),
  };
}
