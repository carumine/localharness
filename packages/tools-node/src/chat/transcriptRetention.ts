/**
 * Retention for the shared transcripts directory. Every chat of every
 * workspace appends JSONL under ~/.localharness/transcripts; with inline base64
 * screenshots that can grow fast. Hosts apply the fixed aggregate cap at
 * startup. The newest chats always survive even if they exceed that cap.
 */

import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES } from "@localharness/core";
import { runsDirectory } from "./runEventSink.js";
import { transcriptsDirectory } from "./transcriptWriter.js";

export interface TranscriptUsage {
  files: number;
  totalBytes: number;
}

export interface PruneResult {
  deletedFiles: number;
  freedBytes: number;
  remaining: TranscriptUsage;
}

/** Chats never pruned regardless of the byte cap, newest first. */
const KEEP_MOST_RECENT = 3;

interface StoredTranscript {
  path: string;
  bytes: number;
  mtimeMs: number;
}

async function listStoredTranscripts(directory: string): Promise<StoredTranscript[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return []; // no directory yet: nothing stored, nothing to prune
  }
  const stored: StoredTranscript[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(directory, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      stored.push({ path, bytes: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // vanished mid-scan: skip, never abort the whole listing
    }
  }
  return stored;
}

/** Total size of every persisted chat (all workspaces share the directory). */
export async function transcriptUsage(
  directory: string = transcriptsDirectory(),
): Promise<TranscriptUsage> {
  const stored = await listStoredTranscripts(directory);
  return {
    files: stored.length,
    totalBytes: stored.reduce((total, entry) => total + entry.bytes, 0),
  };
}

/**
 * Delete the oldest transcripts until the directory fits the byte cap.
 * The newest KEEP_MOST_RECENT files are always kept even when they alone
 * exceed the cap — pruning trims history, it must never eat the chat the
 * user is looking at. Deletion failures are skipped, not fatal: a chat
 * open in another process simply survives this round.
 */
export async function pruneTranscripts(
  maxTotalBytes: number = DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES,
  directory: string = transcriptsDirectory(),
): Promise<PruneResult> {
  const stored = await listStoredTranscripts(directory);
  stored.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest first

  let kept = 0;
  let keptBytes = 0;
  let deletedFiles = 0;
  let freedBytes = 0;
  for (const entry of stored) {
    if (kept < KEEP_MOST_RECENT || keptBytes + entry.bytes <= maxTotalBytes) {
      kept += 1;
      keptBytes += entry.bytes;
      continue;
    }
    try {
      await rm(entry.path);
      deletedFiles += 1;
      freedBytes += entry.bytes;
    } catch {
      kept += 1;
      keptBytes += entry.bytes;
    }
  }
  return {
    deletedFiles,
    freedBytes,
    remaining: { files: kept, totalBytes: keptBytes },
  };
}

/** Apply the same retention rule to the independent RunEventV1 audit store. */
export async function pruneRunEvents(
  maxTotalBytes: number = DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES,
  directory: string = runsDirectory(),
): Promise<PruneResult> {
  return pruneTranscripts(maxTotalBytes, directory);
}
