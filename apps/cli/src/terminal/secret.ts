/**
 * A passphrase read from the terminal without echo.
 *
 * Only a real terminal is asked: from a pipe the first line would be taken
 * for the passphrase, and the rest of the piped input with it. Without a TTY
 * the caller is told to use the profile's `storage.keyEnv` instead.
 */

import { stderr, stdin } from "node:process";

export type SecretPrompt = (label: string) => Promise<string | undefined>;

export const readSecret: SecretPrompt = (label) => {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let value = "";
    const wasRaw = stdin.isRaw;
    const finish = (result: string | undefined): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stderr.write("\n");
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") {
          finish(value);
          return;
        }
        if (character === "\u0003" || character === "\u0004") {
          finish(undefined);
          return;
        }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " ") value += character;
      }
    };
    stderr.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
};
