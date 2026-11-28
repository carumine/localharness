/**
 * The version the CLI reports: `--version`, the support report and a run's
 * manifest.
 *
 * From a checkout or an npm install it is read from the package.json next to
 * the code. The standalone executable has no package.json beside it — esbuild
 * folded the code into one file inside a Node binary — so the build script
 * writes the version into the bundle as `__LOCALHARNESS_VERSION__`, and that
 * constant wins when it is there. Without it the standalone printed
 * "unknown".
 */

import { productVersion } from "@localharness/host";

/** Replaced by esbuild's `--define` in the standalone build; absent elsewhere. */
declare const __LOCALHARNESS_VERSION__: string | undefined;

/** The version written into the standalone bundle, or undefined in any other build. */
export function bundledVersion(): string | undefined {
  return typeof __LOCALHARNESS_VERSION__ === "string" && __LOCALHARNESS_VERSION__ !== ""
    ? __LOCALHARNESS_VERSION__
    : undefined;
}

/** The bundled version, else the one the given package.json declares, else "unknown". */
export async function cliVersion(packageJsonPath: string): Promise<string> {
  return bundledVersion() ?? (await productVersion(packageJsonPath));
}
