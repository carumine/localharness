#!/usr/bin/env node

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { EventBroker, mirrorHttpHelpers, startWebServer } from "./host/server.js";
import { MirrorRoutes } from "./host/mirrorRoutes.js";
import { MirrorStore } from "./host/mirrorStore.js";
import {
  DEFAULT_VAPID_SUBJECT,
  isLoopbackAddress,
  parseWebOptions,
  WEB_USAGE,
  WebUsageError,
  type WebOptions,
} from "./options.js";
import { WebSession, webPackageVersion } from "./host/session.js";
import { AuthTokenError, readAuthToken, tokenMatches } from "./host/authToken.js";
import {
  defaultPublishedDirectory,
  PUBLISHED_MAX_BYTES_DEFAULT,
  PublishedStore,
} from "./host/publishedStore.js";
import { createPublishedHub, isHubBaseUrl, PUBLISHED_VIEW_PREFIX } from "./host/publishedRoutes.js";
import { artifactBuildId } from "@localharness/host";
import { ConfigError } from "@localharness/core";
import {
  ArtifactHubConfigError,
  artifactsDirectory,
  loadHostSettings,
  readArtifactHubTokenFile,
} from "@localharness/tools-node";
import {
  chooseStartupChat,
  LastChatMemory,
  lastChatKey,
  openLastChat,
  openStartupChat,
  StartupChatError,
} from "./host/startupChat.js";
import { HostNotifier, type NotificationChannel, WebhookChannel, WebPushChannel } from "./notify/notifier.js";
import { PushStore, PushStoreError } from "./notify/pushStore.js";
import { notificationRoutes } from "./notify/routes.js";

/**
 * Start the web host from a terminal, and keep it running until a signal.
 *
 * The order matters: the broker exists before the session, because the session
 * publishes lifecycle events while it is still being built and they would
 * otherwise be dropped; the server is listening before `session.start()`, so
 * the endpoint probe it kicks off can already reach a browser that connects.
 *
 * Shutdown is idempotent and settles both halves — the listener and the
 * session — even if one of them refuses, because a refused close must not
 * leave child processes, MCP servers or an unflushed transcript behind.
 *
 * Everything that can make a service fail at the start fails before the
 * listener opens: the token file, an explicit VAPID key file, and the chat of
 * `--resume`. The notifier sees every message the pages see, on the same
 * publisher, and sends only when no page is looking.
 */
export async function startWeb(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  // The webHost: section of config.yaml under the flags. Not read for --help
  // and --version, which must answer even when the file has a mistake in it.
  const infoOnly = argv.some((argument) => argument === "--help" || argument === "-h" || argument === "--version");
  const hostSettings = infoOnly ? undefined : await loadHostSettings(process.env);
  const options = parseWebOptions(argv, hostSettings?.settings?.webHost);
  if (options.help) {
    process.stdout.write(`${WEB_USAGE}\n`);
    return;
  }
  if (options.version) {
    process.stdout.write(`localharness-web ${await webPackageVersion()} (build ${await artifactBuildId()})\n`);
    return;
  }

  // Read before anything starts: a token file that is missing, too open or
  // too short stops the host rather than leaving it up without a credential.
  const authToken = options.authTokenFile ? await readAuthToken(options.authTokenFile) : undefined;
  // The mirror token is a second, narrower credential: it lets another machine
  // push copies of a chat that runs there, and nothing else. Read before
  // anything starts, so a file with the wrong mode stops the service instead of
  // leaving a hub that silently accepts nobody.
  const mirrorToken = options.mirrorTokenFile
    ? await readAuthToken(options.mirrorTokenFile, "--mirror-token-file")
    : undefined;

  // The artifact hub, when this host was asked to keep other machines' pages.
  // Its push token is read before the listener opens for the same reason the
  // chat token is: a hub that cannot authenticate its writers must not come up
  // at all, not even to serve the pages it already has.
  const published = await buildPublishedHub(options, authToken);
  const broker = new EventBroker();
  const chatStorageRoot = join(homedir(), ".localharness", "web-chat");
  await mkdir(chatStorageRoot, { recursive: true, mode: 0o700 });

  // An explicit key file is checked now, so a wrong one stops the service;
  // the default one is created only when a page first enables notifications.
  const pushStore = new PushStore(options.vapidKeyFile ? { vapidKeyFile: options.vapidKeyFile } : {});
  if (options.vapidKeyFile) await pushStore.keys();
  const channels: NotificationChannel[] = [
    new WebPushChannel(pushStore, { subject: options.vapidSubject ?? DEFAULT_VAPID_SUBJECT }),
    ...(options.notifyWebhook ? [new WebhookChannel(options.notifyWebhook)] : []),
  ];
  let session: WebSession | undefined;
  const notifier = new HostNotifier({
    channels,
    isIdle: () => broker.activeClientCount === 0,
    profile: () => session?.profile ?? options.profile ?? "default",
  });

  const memory = options.resumeLast ? new LastChatMemory(lastChatKey(options.profile)) : undefined;
  const startupChat = await chooseStartupChat(chatStorageRoot, options, memory);

  session = await WebSession.create(
    {
      workspaceRoot: chatStorageRoot,
      mode: "chat",
      ...(options.profile ? { profile: options.profile } : {}),
    },
    (message) => {
      broker.publish(message);
      notifier.observe(message);
    },
  );
  const active = session;

  // Copies of chats that run on other machines, kept beside this host's own and
  // written through the same storage codec: encrypted at rest when the chats
  // are, under a purpose of their own so a copy can never be read as one of
  // this machine's transcripts. A locked store cannot write them, so the mirror
  // stays off and says so at startup rather than failing on the first batch.
  let mirrorStore: MirrorStore | undefined;
  let mirror: MirrorRoutes | undefined;
  if (mirrorToken !== undefined) {
    if (active.storage.locked) {
      process.stderr.write(
        "LocalHarness Web: the storage key is not unlocked, so mirrored chats have nowhere to be written; --mirror-token-file is ignored.\n",
      );
    } else {
      mirrorStore = new MirrorStore({
        codec: () => active.storage.codec("mirror"),
        ...(options.mirrorRetentionDays === undefined ? {} : { retentionDays: options.mirrorRetentionDays }),
        ...(options.mirrorMaxMb === undefined ? {} : { maxTotalBytes: options.mirrorMaxMb * 1024 * 1024 }),
      });
      mirror = new MirrorRoutes({ store: mirrorStore, broker, mirrorToken, http: mirrorHttpHelpers });
      // Retention is counted from the owner's last event, and a hub runs for
      // weeks: the store forgets quiet copies now and then every hour, not only
      // at startup, and stops with `close()` below.
      await mirrorStore.startRetention((error) => {
        process.stderr.write(`LocalHarness Web could not forget old mirrored chats: ${String(error)}\n`);
      });
    }
  }

  let startupNote = startupChat.note;
  if (startupChat.id !== undefined && options.resume !== undefined) {
    // An explicit --resume that does not open stops the start (exit 1).
    try {
      await openStartupChat(active, startupChat.id);
    } catch (error) {
      await active.dispose();
      throw error;
    }
  } else if (startupChat.id !== undefined) {
    // --resume-last: a remembered chat that will not open is a warning, not a
    // service that fails five times and stays down.
    startupNote =
      (await openLastChat(active, startupChat.id, (line) => process.stderr.write(`LocalHarness Web: ${line}\n`))) ??
      startupNote;
  }
  if (memory) {
    const remember = (id: string): void => {
      void memory.remember(id).catch((error: unknown) => {
        process.stderr.write(`LocalHarness Web could not remember the active chat: ${String(error)}\n`);
      });
    };
    remember(active.chatId);
    active.onChatChange(remember);
  }

  const server = await startWebServer(active, broker, options.port, {
    host: options.host,
    allowedHosts: options.allowedHosts,
    ...(authToken ? { authToken } : {}),
    ...(published ? { published } : {}),
    notifications: notificationRoutes(pushStore, notifier),
    ...(mirror ? { mirror } : {}),
  });
  active.start(() => broker.clientCount > 0);

  if (options.noAuth && !isLoopbackAddress(options.host)) {
    process.stderr.write(
      `LocalHarness Web warning: --no-auth on ${options.host}: whoever reaches this port can use the chat and run its tools on this machine.\n`,
    );
  }

  process.stdout.write(
    [
      "LocalHarness Web is ready.",
      `Open ${server.origin}`,
      ...(options.fromConfig && hostSettings
        ? [`From ${hostSettings.path} (webHost): ${options.fromConfig.join(", ")}; flags given on the command line win.`]
        : []),
      "Mode: private artifact workspace (web, scripts and file tools follow profile policy)",
      ...(isLoopbackAddress(options.host) && options.allowedHosts.length === 0
        ? []
        : [`Listening on ${options.host}, answering ${options.allowedHosts.join(", ") || "loopback only"}.`]),
      ...(authToken
        ? [`Authentication: shared token from ${options.authTokenFile} (Bearer header, or open /?token=<token> once).`]
        : isLoopbackAddress(options.host) && options.allowedHosts.length === 0
          ? []
          : ["This surface has no authentication: whoever reaches the port can use the chat."]),
      ...(mirror
        ? [
            `Mirrored chats: accepted from an owner holding the token in ${options.mirrorTokenFile}; copies are read-only here${
              mirrorStore === undefined ? "" : ` and live in ${mirrorStore.root}`
            }.`,
          ]
        : []),
      ...(published
        ? [
            `Artifact hub: another machine deposits pages on POST ${published.pushPath} with the push token; they read at ${published.publicBaseUrl}/… with the chat token.`,
          ]
        : []),
      ...(startupNote ? [startupNote] : []),
      ...(startupChat.id !== undefined || options.resumeLast ? [`Chat: ${active.chatId}`] : []),
      `Notifications: Web Push to the pages that enable it${
        options.notifyWebhook ? `, and a webhook to ${new URL(options.notifyWebhook).host}` : ""
      }; sent only when no page is in view.`,
      "Press Ctrl+C to stop.",
      "",
    ].join("\n"),
  );

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await Promise.allSettled([server.close(), active.dispose(), notifier.settle(), mirrorStore?.close()]);
  };
  process.once("SIGINT", () => void close().then(() => process.exit(0)));
  process.once("SIGTERM", () => void close().then(() => process.exit(0)));
}

/**
 * The hub this host serves, or undefined when it was not asked for one.
 *
 * The address the hub hands out is checked against the routes this host
 * actually serves: a base URL that does not end in `/a` produces links to a
 * 404, and those links get written into chats that outlive this conversation.
 * Guessing it from a `Host` header was the alternative and it is worse — a
 * proxy that forwards a different name would silently change what a chat says
 * a page is called.
 */
async function buildPublishedHub(options: WebOptions, authToken: string | undefined) {
  if (options.publishedTokenFile === undefined || options.publishedBaseUrl === undefined) {
    return undefined;
  }
  if (authToken === undefined) {
    throw new WebUsageError("--published-token-file needs --auth-token-file: pages are read with the chat's credential");
  }
  if (!isHubBaseUrl(options.publishedBaseUrl)) {
    throw new WebUsageError(
      `--published-base-url must point at this host's artifact prefix, a URL whose path is ${PUBLISHED_VIEW_PREFIX} or ends with it (got ${options.publishedBaseUrl}): pages are served there and nowhere else`,
    );
  }
  const pushToken = await readArtifactHubTokenFile(options.publishedTokenFile, "--published-token-file");
  // The push token writes and the chat token reads; one value in both files
  // would hand every publisher the chat, and every reader the right to publish.
  if (tokenMatches(pushToken, authToken)) {
    throw new WebUsageError(
      `--published-token-file ${options.publishedTokenFile} holds the same token as --auth-token-file ${options.authTokenFile}: the push token must be a different secret from the one that opens the chat`,
    );
  }
  return createPublishedHub({
    pushToken,
    publicBaseUrl: options.publishedBaseUrl,
    store: new PublishedStore({
      directory:
        options.publishedDir === undefined
          ? defaultPublishedDirectory()
          : artifactsDirectory({ directory: options.publishedDir }),
      retentionDays: options.publishedRetentionDays,
      maxBytes:
        options.publishedMaxMb === undefined
          ? PUBLISHED_MAX_BYTES_DEFAULT
          : options.publishedMaxMb * 1024 * 1024,
    }),
  });
}

// A usage mistake prints the usage and exits 1; anything else prints the reason.
// Neither throws: an unhandled rejection here would lose the message that says
// what went wrong.
void startWeb().catch((error) => {
  if (
    error instanceof ConfigError ||
    error instanceof AuthTokenError ||
    error instanceof ArtifactHubConfigError ||
    error instanceof StartupChatError ||
    error instanceof PushStoreError
  ) {
    process.stderr.write(`LocalHarness Web could not start: ${error.message}\n`);
  } else if (error instanceof WebUsageError) {
    process.stderr.write(`${error.message}\n\n${WEB_USAGE}\n`);
  } else {
    process.stderr.write(`LocalHarness Web could not start: ${String(error)}\n`);
  }
  process.exitCode = 1;
});
