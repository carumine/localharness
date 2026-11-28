#!/usr/bin/env node
/**
 * Release gate: the tag being built must be the version being shipped.
 *
 * Runs first in the release workflow, before anything is compiled. A `v1.2.3`
 * tag on a tree whose manifest says `1.2.4` would produce an artifact whose
 * name and whose self-reported version disagree — and the manifest is what ends
 * up inside the binary, so the tag would be the lie. Catching it here costs a
 * second; catching it after publication costs a retracted release.
 *
 * A manual dispatch has no tag to check and is reported as such rather than
 * failing: `workflow_dispatch` exists precisely to build without tagging.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
const refType = process.env.LOCALHARNESS_RELEASE_REF_TYPE;
const tag = process.env.LOCALHARNESS_RELEASE_TAG;

if (refType === "tag" && tag !== `v${version}`) {
  process.stderr.write(`release tag ${tag ?? "<missing>"} does not match package version v${version}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    refType === "tag"
      ? `release tag ${tag} matches package version ${version}\n`
      : `manual build for package version ${version}\n`,
  );
}
