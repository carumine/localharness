import type { TranscriptEvent } from "@localharness/protocol";

/** Minimal sink kept independent from VS Code so health reporting is testable. */
export interface SessionHealthLog {
  appendLine(value: string): void;
}

export type SessionHealthNotification = (message: string) => void;

/**
 * Content-free operational trail for the chat transport.
 *
 * The append-only transcript remains the detailed audit record. This channel
 * deliberately records only event identity and failure metadata: copying user
 * prompts, model text or tool observations into an Output Channel would create
 * a second, less controlled store of workspace content.
 */
export class SessionHealthReporter {
  private readonly reported = new Set<string>();

  constructor(
    private readonly output: SessionHealthLog,
    private readonly notify: SessionHealthNotification,
  ) {}

  transcriptEvent(event: TranscriptEvent, transcriptPath: string): void {
    this.output.appendLine(
      `[transcript] seq=${event.seq} type=${event.type}${eventDetail(event)} path=${transcriptPath}`,
    );
  }

  persistenceFailure(error: unknown, transcriptPath: string): void {
    this.failureOnce(
      `persistence:${transcriptPath}`,
      `[persistence] path=${transcriptPath} error=${printable(error)}`,
      "LocalHarness could not persist the current transcript. See the LocalHarness Session output.",
    );
  }

  /**
   * The run contract could not be written. The turn itself still happened and
   * the session transcript is unaffected — what is lost is the public,
   * host-neutral record of it, which is exactly what an audit would go looking
   * for, so it is said out loud rather than swallowed.
   */
  runContractFailure(error: unknown, runPath: string): void {
    this.failureOnce(
      `run-contract:${runPath}`,
      `[run-contract] path=${runPath} error=${printable(error)}`,
      "LocalHarness could not write this turn's run record. The chat transcript is unaffected; see the LocalHarness Session output.",
    );
  }

  deliveryFailure(error: unknown, transcriptPath?: string): void {
    const path = transcriptPath ?? "unavailable";
    this.failureOnce(
      `delivery:${path}`,
      `[webview] message delivery failed path=${path} error=${printable(error)}`,
      "LocalHarness's chat renderer stopped receiving events. The transcript remains the source of truth; see the LocalHarness Session output.",
    );
  }

  rendererTimeout(transcriptPath?: string): void {
    const path = transcriptPath ?? "unavailable";
    this.failureOnce(
      `renderer:${path}`,
      `[webview] ready handshake timed out path=${path}`,
      "LocalHarness's chat renderer did not start. Reopen the Chat view or inspect the transcript from the command palette.",
    );
  }

  private failureOnce(key: string, line: string, message: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.output.appendLine(line);
    this.notify(message);
  }
}

function eventDetail(event: TranscriptEvent): string {
  switch (event.type) {
    case "tool_call_finished":
      return event.outcome.status === "succeeded"
        ? " status=succeeded"
        : ` status=${event.outcome.status} code=${event.outcome.error.code}`;
    case "turn_stopped":
      return ` reason=${event.reason}`;
    case "degeneration_detected":
      return ` channel=${event.channel ?? "unknown"} recovered=${String(event.recovered)}`;
    case "warning_opened":
      return ` warning=${event.warning.kind}`;
    default:
      return "";
  }
}

function printable(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
