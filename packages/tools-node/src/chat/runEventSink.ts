/**
 * Where a run's public contract lands on disk, for every host.
 *
 * The headless CLI already wrote its RunEventV1 stream to a file; VS Code
 * built the same stream in memory and dropped it when the turn ended. That
 * asymmetry is why "the two adapters agree" could only ever be checked by
 * calling one shared projection twice — there was no second file to compare.
 *
 * The writer is deliberately the same object in both hosts. Its rules:
 * exclusive create, so an existing path stops the caller instead of gaining a
 * second run; one open handle; and the first write error remembered and
 * re-thrown from `flush`, because losing the tail of a run's own record in
 * silence is how a run comes to look complete when it is not.
 *
 * Writes reach the OS as they happen, so a killed process leaves everything it
 * had already emitted. They are not fsync'd per event: that would be a
 * durability claim about power loss that nobody here has measured.
 */

import { open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type LineCodec, plainCodec } from "../storage/jsonlCodec.js";
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from "./transcriptWriter.js";

/**
 * Default location for run contracts: ~/.localharness/runs.
 *
 * Deliberately not the transcripts directory. That one is scanned to list and
 * retain chats, and a run sidecar sitting in it would read as a chat nobody
 * started.
 */
export function runsDirectory(): string {
  return join(homedir(), ".localharness", "runs");
}

/** The path a host writes one run's contract to, by run id. */
export function defaultRunEventPath(runId: string): string {
  return join(runsDirectory(), `${runId}.jsonl`);
}

/** Raised when the target path is already occupied by a previous run. */
export class RunEventSinkExistsError extends Error {
  constructor(readonly filePath: string) {
    super(
      `transcript ${filePath} already exists: a run transcript is a single-run file, so LocalHarness will not append a second run to it`,
    );
    this.name = "RunEventSinkExistsError";
  }
}

export class RunEventSink {
  private handle: FileHandle | undefined;
  private chain = Promise.resolve();
  private failure: Error | undefined;

  constructor(
    readonly filePath: string,
    private readonly codec: LineCodec = plainCodec,
  ) {}

  async open(): Promise<void> {
    await ensurePrivateDirectory(dirname(this.filePath));
    try {
      this.handle = await open(this.filePath, "wx", PRIVATE_FILE_MODE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new RunEventSinkExistsError(this.filePath);
      }
      throw error;
    }
    const header = this.codec.header();
    if (header !== undefined) this.writeLine(header);
  }

  /** Queue one event. Ordering is preserved; errors surface at `flush`. */
  append(value: unknown): void {
    this.writeLine(this.codec.encode(JSON.stringify(value)));
  }

  private writeLine(record: string): void {
    const line = `${record}\n`;
    this.chain = this.chain.then(async () => {
      if (this.failure !== undefined || this.handle === undefined) return;
      try {
        await this.handle.write(line, null, "utf8");
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
      }
    });
  }

  /** Wait for every queued append and surface the first one that failed. */
  async flush(): Promise<void> {
    await this.chain;
    if (this.failure !== undefined) throw this.failure;
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }
}

/** Open a sink, or fail closed if the path is taken or unopenable. */
export async function createRunEventSink(
  filePath: string,
  codec: LineCodec = plainCodec,
): Promise<RunEventSink> {
  const sink = new RunEventSink(filePath, codec);
  await sink.open();
  return sink;
}
