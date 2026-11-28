/**
 * The "+" → Remote control switch, as the extension host runs it.
 *
 * The webview asks for one thing (`mirror_toggle`) and gets one report back
 * (`mirror_state`). Everything in between happens here, for one reason: the two
 * things the switch needs — a hub URL and the path of a file holding the hub's
 * token — must never be typed into a webview. Whatever is typed into the chat
 * box is recorded in the transcript, and a transcript is exactly what this
 * feature copies to another machine. A token in a chat would be copied along
 * with the chat, and then sit in the hub's file forever.
 *
 * The confirmation is the point of this file. Switching the mirror on sends the
 * whole conversation, from its first event, to another machine: what the reader
 * typed, what the model answered, and the output of every tool call in between,
 * which is often the content of files. That is not a setting to flip by
 * accident, so it is said in full before anything leaves, together with the one
 * thing the other machine does NOT get — the ability to run anything. The model,
 * the tools, the files and the approvals stay on this host.
 *
 * What the other machine does get is a mailbox. Text a viewer leaves arrives
 * here, is collected in an inbox no code but a person can drain, and is shown to
 * the owner as a draft in the composer: it becomes a message only when someone at
 * this keyboard presses Send. The offer is the owner's, per menu item, and taking
 * it back needs no restart — the hub refuses the text with the copy's own answer.
 * So the honest sentence is not "the other device only reads" but "it can leave
 * text, and nothing moves here until you say so", which is what `startDetail`
 * says and what the badge repeats while the copy is running.
 *
 * Nothing here is persisted beyond the session: the hub URL and token path a
 * reader types are remembered for the next toggle and never written to settings.
 */

import { hostname } from "node:os";
import {
  createMirrorInbox,
  MirrorConfigError,
  normalizeMirrorUrl,
  readMirrorTokenFile,
  type MirrorGate,
  type MirrorIncoming,
  type MirrorInboxItem,
  type MirrorSettings,
} from "@localharness/tools-node";

/** What the switch shows and asks, as a seam: the flow is testable without VS Code. */
export interface MirrorControlUi {
  /** Hub origin, e.g. `http://pi.local:8080`. Undefined means the reader backed out. */
  askHubUrl(defaultValue: string): Promise<string | undefined>;
  /** Path of the file holding the hub's token. Undefined means the reader backed out. */
  askTokenFile(defaultValue: string): Promise<string | undefined>;
  /** The one confirmation. The answer also decides whether credentials are masked. */
  confirmStart(detail: string): Promise<"masked" | "plain" | undefined>;
  confirmStop(detail: string): Promise<boolean>;
  inform(text: string): void;
  error(text: string): void;
}

/** What this window is configured with, read again on every toggle. */
export interface MirrorControlConfig {
  /** `localharness.mirror.url` or `LOCALHARNESS_MIRROR_URL`; "" when unset. */
  hubUrl: string;
  /** `localharness.mirror.tokenFile`; "" when unset. Never the token itself. */
  tokenFile: string;
  /** The label the hub shows for this machine; "" to fall back to the host name. */
  host: string;
  /** Mask credentials by default. The confirmation still asks, and wins. */
  redact: boolean;
  /** Profile name to show on the hub. */
  profile?: string;
}

/** What the webview needs to draw the badge and the menu item. No token, no path. */
export interface MirrorStateReport {
  enabled: boolean;
  hubUrl: string;
  host: string;
  redact: boolean;
  /** Chats this session has opened: what switching on would cover. */
  chats: number;
  /** Whether this machine is offering its mailbox to a viewer right now. */
  acceptsInput: boolean;
  /** Text that has arrived and the webview has not shown yet. */
  waiting: number;
}

export interface MirrorControlOptions {
  gate: MirrorGate;
  ui: MirrorControlUi;
  configured(): MirrorControlConfig;
  /** Sent after anything changed, so the badge and the menu agree with the host. */
  onState(): void;
  /** One line per mirror event, for whoever is watching the host's log. */
  log?(message: string): void;
  /**
   * Text a viewer left, new since the last call. The view decides where it goes —
   * in this extension, into the composer as a draft — and answers with
   * `ackViewerText` once it is on screen. Nothing here shows it or sends it: the
   * mirror's job ends at handing the words over, the same line the CLI follows.
   */
  onViewerText?(texts: readonly string[], waiting: number): void;
}

export interface MirrorControl {
  /** The webview asked for the switch. Never throws: a failure is reported, not thrown. */
  toggle(): Promise<void>;
  /**
   * Light the mirror because the settings or the environment already asked for
   * it, with no dialog and no answer to record. The mailbox is attached the same
   * way, so the copy takes text whichever door it came through.
   */
  enableFromSettings(settings: MirrorSettings): void;
  /** Open or close the mailbox, the way `/remote input on|off` does in the CLI. */
  setInputAccept(on: boolean): void;
  /**
   * The view has put the oldest `count` messages in front of the owner. Until it
   * says so they stay in the inbox: a message nobody has shown is still waiting,
   * and a window that was closed is not a reason to lose one.
   */
  ackViewerText(count: number): void;
  /** What has arrived and is not on screen yet, oldest first, for a view that just opened. */
  pendingViewerText(): readonly MirrorInboxItem[];
  report(): MirrorStateReport;
}

/** The hub URL as the reader will see it in a question: no trailing slash. */
function shortHub(hubUrl: string): string {
  return hubUrl.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
}

/**
 * What switching on sends, in the reader's language and in full. Written as a
 * function so the wording is one thing and can be tested as one thing.
 */
export function startDetail(hubUrl: string, host: string, chats: number): string {
  return [
    `Copy this session's ${chats === 1 ? "chat" : `${chats} chats`} to ${shortHub(hubUrl)}, shown there as "${host}".`,
    "",
    "What leaves this machine, and keeps going while the chats run:",
    "  • every message and every tool result of each chat, from its FIRST event,",
    "    including the turns made before this switch and the content of files they read",
    "  • the machine name, the workspace path and the model profile name",
    "",
    "What does not leave:",
    "  • the model, the tools, the files and the approvals: everything keeps running here",
    "  • the other device cannot run anything there, approve anything, or reach this",
    "    machine's files, keys or settings",
    "",
    "What can come back:",
    "  • text only, into a mailbox this machine offers: it lands in the composer as a",
    "    draft and becomes a message only if you press Send. \"+\" → Text from viewer",
    "    closes the mailbox; while it is closed the hub refuses the text.",
    "",
    "The hub keeps the copy with its own storage settings — encrypted only if that hub",
    "encrypts its chats — until its retention removes it. Over a plain http hub the copy",
    "travels unencrypted across the network: on an untrusted network, use https or a tunnel.",
  ].join("\n");
}

/** The same honesty on the way out: what stopping does and does not take back. */
export function stopDetail(hubUrl: string): string {
  return [
    `Stop copying to ${shortHub(hubUrl)}?`,
    "",
    "Nothing more leaves this machine. The copy already on the hub stays there until its",
    "retention removes it, or until a chat with the same name is deleted on this machine,",
    "which also asks the hub to drop that copy.",
  ].join("\n");
}

export function createMirrorControl(options: MirrorControlOptions): MirrorControl {
  // Remembered for the next question only, and only the paths: the token is read
  // again from its file every time, so a rotated token takes effect on the next
  // toggle instead of staying in memory as a copy of a secret.
  let lastHubUrl = "";
  let lastTokenFile = "";
  // What a viewer left, held here until the view says it is on screen. The hub
  // forgets a message the moment it hands it over, so this is the only copy of it
  // on this machine: a window that was closed when the text arrived must not be a
  // reason for the words to disappear, and they stay until someone shows them.
  const inbox = createMirrorInbox({
    onProblem: (message) => {
      options.log?.(message);
      options.ui.error(`Viewer text: ${message}`);
    },
  });
  // The mailbox offer, the same switch `/remote input on|off` is in the CLI. On
  // by default, and the default is visible where it matters: the box on the other
  // screen appears only while this is on and a batch has carried the flag there —
  // on the next event, or by the client's heartbeat, at worst within 30 seconds.
  let takeText = true;

  const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  /** Hand new text to the view, once per message: a redelivery says nothing. */
  const handOver = (items: readonly MirrorIncoming[], chatId: string): void => {
    if (inbox.collect(items, chatId) === 0) return;
    options.onViewerText?.(items.map((item) => item.text), inbox.count);
    options.onState();
  };

  /**
   * Light the gate with this control's mailbox attached. Every way the mirror
   * starts goes through here — the switch, and the settings or environment that
   * already name a hub — so a copy that began without anyone being asked takes
   * text under the same offer and closes it with the same menu item.
   */
  const light = (settings: MirrorSettings): void => {
    options.gate.enable({ ...settings, onInput: handOver, acceptsInput: () => takeText });
  };

  const report = (): MirrorStateReport => {
    const gate = options.gate;
    return {
      enabled: gate.enabled,
      hubUrl: gate.hubUrl,
      host: gate.hostLabel,
      redact: gate.redact,
      chats: gate.chats,
      acceptsInput: takeText,
      waiting: inbox.count,
    };
  };

  const start = async (): Promise<void> => {
    const configured = options.configured();
    const ui = options.ui;
    let rawHubUrl = configured.hubUrl.trim();
    let rawTokenFile = configured.tokenFile.trim();
    if (rawHubUrl === "") {
      const typed = await ui.askHubUrl(lastHubUrl);
      if (typed === undefined) return;
      rawHubUrl = typed.trim();
    }
    if (rawTokenFile === "") {
      const typed = await ui.askTokenFile(lastTokenFile);
      if (typed === undefined) return;
      rawTokenFile = typed.trim();
    }
    let hubUrl: string;
    try {
      hubUrl = normalizeMirrorUrl(rawHubUrl, "hub URL");
    } catch (error) {
      ui.error(messageOf(error));
      return;
    }
    let token: string;
    try {
      token = await readMirrorTokenFile(rawTokenFile);
    } catch (error) {
      // The message names the file and what is wrong with it (permissions,
      // length); it never contains the token, so it is safe to show.
      ui.error(messageOf(error));
      return;
    }
    const host = configured.host.trim() || hostname() || "unknown";
    const choice = await ui.confirmStart(startDetail(hubUrl, host, options.gate.chats));
    if (choice === undefined) return;
    try {
      light({
        hubUrl,
        token,
        host,
        // The reader's answer wins over the setting: the dialog is the moment
        // the decision is actually made, and "masked" is the safe default there.
        redact: choice === "masked",
        ...(configured.profile ? { profile: configured.profile } : {}),
        ...(options.log ? { log: options.log } : {}),
      });
    } catch (error) {
      ui.error(
        error instanceof MirrorConfigError
          ? messageOf(error)
          : `Could not start the mirror: ${messageOf(error)}`,
      );
      return;
    }
    lastHubUrl = hubUrl;
    lastTokenFile = rawTokenFile;
    ui.inform(
      `Copying this session's chats to ${shortHub(hubUrl)} as "${host}"` +
        `${choice === "masked" ? ", credentials masked" : ""}. ` +
        `Everything runs here; a viewer can leave text, and it waits for you to send it.`,
    );
  };

  const stop = async (): Promise<void> => {
    const gate = options.gate;
    const hubUrl = gate.hubUrl;
    if (!(await options.ui.confirmStop(stopDetail(hubUrl)))) return;
    await gate.disable();
    // Text that arrived while nobody was looking is handed over one last time
    // instead of being thrown away with the connection: it is the viewer's words
    // and the owner's to read, and the composer is the only place either of them
    // sees them. What the view does not take stays in the inbox for the next one.
    const waiting = inbox.pending();
    if (waiting.length > 0) options.onViewerText?.(waiting.map((item) => item.text), waiting.length);
    options.ui.inform(`Stopped copying to ${shortHub(hubUrl)}. The copy there stays until its retention removes it.`);
  };

  return {
    async toggle(): Promise<void> {
      try {
        await (options.gate.enabled ? stop() : start());
      } catch (error) {
        // A dialog that failed to open, or a gate that threw where it should not:
        // said once, and the state is still reported so the badge is not a lie.
        options.ui.error(`Mirror: ${messageOf(error)}`);
      } finally {
        options.onState();
      }
    },
    enableFromSettings(settings) {
      light(settings);
    },
    setInputAccept(on) {
      if (takeText === on) return;
      takeText = on;
      // Opening is nudged so the next read happens now and the box on the other
      // screen appears with it; closing is not, because while the offer is off the
      // client asks for nothing. The flag itself travels on the next batch or
      // heartbeat, so the box there does not vanish this instant.
      if (on) options.gate.inputsChanged();
      // Said out loud because the other screen changes with it, and the person
      // here is the only one who can see both.
      options.log?.(
        on
          ? "viewer text accepted: it arrives as a draft you send"
          : "viewer text refused: the hub will not queue more for these chats",
      );
      options.onState();
    },
    ackViewerText(count) {
      if (inbox.take(count).length === 0) return;
      options.onState();
    },
    pendingViewerText() {
      return inbox.pending();
    },
    report,
  };
}
