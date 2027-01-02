/**
 * From what a `localharness-web` host publishes to what the webview draws.
 *
 * Pure functions, no I/O: given one message from the host's event stream, they
 * return the webview messages a local session would have posted for the same
 * fact. Most cross unchanged — the two hosts share the transcript events, the
 * stream deltas, the progress and the cost line — so this file is mostly the
 * places where the two protocols name the same thing differently:
 *
 *   - a bootstrap is a whole snapshot: a chat reset, then its transcript replayed;
 *   - a session state becomes the status, profile, permission, SSH and recording
 *     messages the webview already knows;
 *   - a decision becomes the approval card of the local session, with the web's
 *     `allow_session` named `allow_chat` as the card names it;
 *   - a notice becomes a command card, the webview's out-of-transcript note.
 *
 * Nothing here decides anything. A message of a type this file does not know is
 * dropped: the stream is a view of state, and the next bootstrap carries it.
 */

import { type ChatPermissionMode, isChatPermissionMode } from "../chat/permissions.js";

/** What this file reads of the host's `WebSessionSnapshot`; everything else is ignored. */
export interface RemoteSnapshot {
  mode?: string;
  profile: string;
  profiles?: Array<{ name: string; model?: string; location?: string }>;
  model?: string;
  servedModel?: string;
  location?: string;
  connected?: boolean;
  contextSize?: number;
  supportsImages?: boolean;
  recording?: { on: boolean; held: number; allowed: boolean; encrypted: boolean; text: string };
  busy?: boolean;
  /** Host-owned messages waiting for the current turn, when supported. */
  queued?: number;
  queuesMessages?: boolean;
  permissionMode?: string;
  sshMode?: string;
  /** Set by hosts whose session modes never lift a profile deny. */
  deniesHold?: boolean;
  policies?: Record<string, string>;
  events?: unknown[];
  pendingDecisions?: RemoteDecision[];
  chatId?: string;
  /** The host may send its path too; only the basename is ever displayed. */
  workspace?: { name?: string; path?: string };
}

export type RemoteDecision =
  | { id: string; kind: "tool"; callId: string; tool: string; detail: string }
  | { id: string; kind: "warning"; warningId?: string; detail: string };

export interface Translation {
  /** Messages for the webview, in order. */
  webview: unknown[];
  /** The snapshot carried by a bootstrap or session state, for the controller. */
  state?: RemoteSnapshot;
  /** Whether the snapshot replaced the whole chat (a bootstrap). */
  bootstrap?: boolean;
  /** A post-turn warning to put to the user; it has no tool card to hang on. */
  warning?: { id: string; detail: string };
}

/** Messages whose shape is the same on both hosts. */
const PASS_THROUGH = new Set([
  "event",
  "delta",
  "reasoning_delta",
  "prompt_progress",
  "generation_progress",
  "generation_started",
  "turn_started",
  "turn_done",
  "queue_state",
  "session_cost",
  "context",
  "command_output",
  "mcp_progress",
  "process_output",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A snapshot, if the value looks like one; anything else is not trusted as state. */
export function asSnapshot(value: unknown): RemoteSnapshot | undefined {
  if (!isRecord(value) || typeof value.profile !== "string") return undefined;
  return value as unknown as RemoteSnapshot;
}

/**
 * The permission selector of the webview has the host's four positions —
 * profile, ask, allow, deny — so the host's mode is shown as it is. A host
 * that reports none, or one this editor does not know, reads as Profile.
 */
export function webviewPermissionMode(state: RemoteSnapshot): ChatPermissionMode {
  return isChatPermissionMode(state.permissionMode) ? state.permissionMode : "profile";
}

/** The remote host plus only the project basename, never a filesystem path. */
export function remoteHostLabel(label: string, state: RemoteSnapshot | undefined): string {
  const written = state?.workspace?.name;
  if (typeof written !== "string") return label;
  const name = written.split(/[\\/]/u).filter(Boolean).at(-1);
  return name && name !== "." && name !== ".." ? `${label} · ${name}` : label;
}

/** The status line: the model the host serves, or why it cannot. */
export function statusMessage(state: RemoteSnapshot, label: string): Record<string, unknown> {
  const supportsImages = state.supportsImages === true;
  if (state.connected === false) {
    return {
      type: "status",
      ok: false,
      text: "the remote host cannot reach its model",
      detail: `${remoteHostLabel(label, state)} is up, but the endpoint of profile "${state.profile}" did not answer`,
      supportsImages,
    };
  }
  return {
    type: "status",
    ok: true,
    profile: state.profile,
    model: state.servedModel ?? state.model ?? state.profile,
    ...(typeof state.contextSize === "number" ? { contextSize: state.contextSize } : {}),
    supportsImages,
    text: `remote: ${remoteHostLabel(label, state)}`,
  };
}

/** Every webview message a session state implies, transcript excluded. */
export function stateMessages(state: RemoteSnapshot, label: string): unknown[] {
  const policies = state.policies ?? {};
  const sshMode =
    state.sshMode === "allow" || state.sshMode === "deny" || state.sshMode === "profile"
      ? state.sshMode
      : "profile";
  return [
    {
      type: "profile_state",
      active: state.profile,
      profiles: (state.profiles ?? [])
        .filter((profile) => isRecord(profile) && typeof profile.name === "string")
        .map((profile) => ({
          name: profile.name,
          ...(profile.model ? { model: profile.model } : {}),
          ...(profile.location ? { location: profile.location } : {}),
        })),
    },
    statusMessage(state, label),
    {
      type: "permission_state",
      mode: webviewPermissionMode(state),
      fileWritesDenied: policies.files === "deny",
      terminalDenied: policies.terminal === "deny",
      ...(typeof policies.files === "string" && typeof policies.terminal === "string"
        ? { effective: { files: policies.files, terminal: policies.terminal } }
        : {}),
    },
    {
      type: "ssh_state",
      mode: sshMode,
      sshPolicy: policies.ssh === "allow" ? "allow" : "blocked",
    },
    {
      type: "recording_state",
      visible: state.recording !== undefined,
      recording: state.recording?.on ?? true,
      undecided: false,
      held: state.recording?.held ?? 0,
      encrypted: state.recording?.encrypted ?? false,
      text: state.recording?.text ?? "",
    },
    ...(state.queuesMessages === true
      ? [{
          type: "queue_state",
          count: typeof state.queued === "number" && state.queued >= 0 ? state.queued : 0,
          // The webview must not consume this counter as its own local FIFO.
          hostOwned: true,
        }]
      : []),
  ];
}

/** The approval card for one pending tool decision. */
function approvalRequested(decision: RemoteDecision): Record<string, unknown> | undefined {
  if (decision.kind !== "tool") return undefined;
  return {
    type: "approval_requested",
    approvalId: decision.id,
    callId: decision.callId,
    tool: decision.tool,
    detail: decision.detail,
  };
}

/**
 * A whole chat from a snapshot: reset, state, every transcript event, the cards
 * still waiting for an answer and, when a turn is running, the busy state.
 */
export function bootstrapMessages(state: RemoteSnapshot, label: string): unknown[] {
  const events = Array.isArray(state.events) ? state.events : [];
  const pending = Array.isArray(state.pendingDecisions) ? state.pendingDecisions : [];
  return [
    { type: "chat_reset" },
    ...stateMessages(state, label),
    ...events.map((event) => ({ type: "event", event })),
    ...pending.map(approvalRequested).filter((message) => message !== undefined),
    ...(state.busy === true ? [{ type: "turn_started" }] : []),
  ];
}

/** Translate one message from the host's stream. */
export function translateHostMessage(message: unknown, label: string): Translation {
  if (!isRecord(message) || typeof message.type !== "string") return { webview: [] };
  const type = message.type;
  if (PASS_THROUGH.has(type)) return { webview: [message] };
  switch (type) {
    case "bootstrap": {
      const state = asSnapshot(message.state);
      return state ? { state, bootstrap: true, webview: bootstrapMessages(state, label) } : { webview: [] };
    }
    case "session_state": {
      const state = asSnapshot(message.state);
      return state ? { state, webview: stateMessages(state, label) } : { webview: [] };
    }
    case "decision_requested": {
      const decision = message.decision as RemoteDecision | undefined;
      if (!isRecord(decision) || typeof decision.id !== "string") return { webview: [] };
      if (decision.kind === "warning") {
        return { webview: [], warning: { id: decision.id, detail: String(decision.detail ?? "") } };
      }
      const card = approvalRequested(decision);
      return { webview: card ? [card] : [] };
    }
    case "decision_resolved": {
      if (typeof message.id !== "string") return { webview: [] };
      const decision = message.decision === "allow_session" ? "allow_chat" : message.decision;
      return { webview: [{ type: "approval_resolved", approvalId: message.id, decision }] };
    }
    case "notice": {
      const level = message.level;
      return {
        webview: [
          {
            type: "command_output",
            title: level === "error" ? "Error" : level === "warning" ? "Warning" : "Notice",
            text: String(message.text ?? ""),
            ok: level !== "error" && level !== "warning",
          },
        ],
      };
    }
    default:
      return { webview: [] };
  }
}
