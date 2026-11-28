/**
 * The two arguments the desktop app accepts, picked out of Electron's argv.
 *
 * Deliberately more forgiving than the CLI and web parsers, and for a reason
 * they do not share: this argv is not the user's alone. Electron and the
 * packaged launcher add flags of their own, so an unknown argument here is
 * normal and is skipped. What is still strict is a LocalHarness flag given without
 * a value — that is a mistake the user made, and it stops startup.
 */
import { resolve } from "node:path";

export interface DesktopOptions {
  workspace?: string;
  profile?: string;
}

/** Electron adds its own flags; consume only the two LocalHarness arguments. */
export function parseDesktopOptions(argv: readonly string[]): DesktopOptions {
  const result: DesktopOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--workspace" && argument !== "--profile") continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value`);
    }
    if (argument === "--workspace") result.workspace = resolve(value);
    else result.profile = value;
    index += 1;
  }
  return result;
}
