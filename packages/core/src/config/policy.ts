/**
 * Compile static tool configuration into the decision function consumed by
 * the orchestrator. Readonly adapters bypass mutation prompts, as does a
 * terminal call whose command line is recognized as read-only; terminal and
 * filesystem mutations deliberately consult separate policy fields.
 */

import type { PolicyDecision } from "@localharness/protocol";
import type { PolicyFn } from "../turn/options.js";
import { type DestructiveContext, destructiveCommandRequest } from "./destructiveCommand.js";
import { isReadOnlyCommandRequest } from "./readOnlyCommand.js";
import { sensitiveFileInRequest } from "./sensitiveFiles.js";
import type { AdmissionPolicy, ToolsConfig } from "./types.js";

export function policyFromConfig(tools: ToolsConfig, context: DestructiveContext = {}): PolicyFn {
  return (request, spec) => {
    // Credential files first, before every fast-path: `read_file .env` is a
    // readonly tool and `cat .env` a read-only command line, and both would
    // otherwise run without asking (found by a security review). Off unless
    // the profile sets it.
    const sensitive = tools.sensitiveFiles ?? "allow";
    if (sensitive !== "allow") {
      const file = sensitiveFileInRequest(request, spec?.category);
      if (file !== undefined) {
        return sensitive === "deny"
          ? {
              ruling: "denied",
              reason: `tools.sensitiveFiles=deny: ${file} looks like an environment, key or credential file, and this profile does not let the agent read or change it`,
            }
          : {
              ruling: "needs_confirmation",
              reason: `tools.sensitiveFiles=ask: ${file} looks like an environment, key or credential file`,
            };
      }
    }
    // MCP admission comes BEFORE the readonly fast-path: whether an external
    // tool is truly read-only is a server claim the host cannot verify.
    if (spec?.category === "mcp") {
      // A tool its server declares read-only may have a policy of its own
      // (the VS Code chat modes set it). The claim is the server's, so it
      // only ever loosens a question: a `deny` in mcpPolicy still refuses.
      if (
        spec.readOnlyHint === true &&
        tools.mcpReadOnlyPolicy !== undefined &&
        tools.mcpPolicy !== "deny"
      ) {
        return ruling(tools.mcpReadOnlyPolicy, "mcpReadOnlyPolicy");
      }
      return ruling(tools.mcpPolicy, "mcpPolicy");
    }
    // The web tools are admitted without asking by default: they change
    // nothing in the workspace, they refuse private addresses on their own,
    // and a prompt before every search made the assistant useless for looking
    // things up. A profile for code that must not leave the machine says
    // `webPolicy: ask` or `deny` (deny also keeps them out of the catalogue).
    // Ruled here by category, before the mutation policies, so a network
    // adapter is never held to `fileWritesPolicy` for not being readonly.
    if (spec?.category === "network") {
      const base = tools.webPolicy ?? "allow";
      const specific =
        request.name === "web_search"
          ? tools.webSearchPolicy
          : request.name === "web_fetch"
            ? tools.webFetchPolicy
            : undefined;
      const key: keyof ToolsConfig =
        request.name === "web_search"
          ? "webSearchPolicy"
          : request.name === "web_fetch"
            ? "webFetchPolicy"
            : "webPolicy";
      const web = base === "deny" ? "deny" : (specific ?? base);
      return web === "allow"
        ? { ruling: "allowed", reason: "network tool" }
        : ruling(web, base === "deny" || specific === undefined ? "webPolicy" : key);
    }
    // The memory store is the host's, outside the workspace, and present only
    // in a profile that enabled it: that was the question, asked once.
    if (spec?.category === "memory") {
      return { ruling: "allowed", reason: "memory tool" };
    }
    // The artifacts folder is the host's, outside the workspace, and a
    // profile offers artifact tools only when it enabled artifacts. The
    // destination is host-computed from a date, a slug and a content hash —
    // the model never names where the copy lands — so the consent question
    // was the profile section, asked once. A profile that denies file writes
    // denies publishing too: a copy that leaves for a server is still a write
    // the profile said no to.
    if (spec?.category === "artifacts") {
      if (tools.fileWritesPolicy === "deny") return ruling("deny", "fileWritesPolicy");
      return { ruling: "allowed", reason: "artifacts tool" };
    }
    if (spec?.readonly) {
      return { ruling: "allowed", reason: "readonly tool" };
    }
    if (spec?.category === "terminal") {
      // `readonly` is declared per tool, but a shell command's effects are per
      // command LINE: `git status` and `rm -rf .` reached the same prompt, and
      // a prompt asked a dozen times for `git log` is a prompt nobody reads.
      // A recognized read-only line is admitted without asking; everything the
      // classifier cannot vouch for keeps asking (see readOnlyCommand.ts).
      // A configured `deny` still wins: this waives the question, not the ban.
      if (tools.terminalPolicy !== "deny" && isReadOnlyCommandRequest(request)) {
        return { ruling: "allowed", reason: "read-only command line" };
      }
      // The other way round: a line that destroys what cannot be brought
      // back is confirmed even where the terminal is allowed — by the profile
      // or by a session mode such as "Approve for me", which set
      // terminalPolicy but never destructiveCommands (destructiveCommand.ts).
      const destructive =
        tools.terminalPolicy === "deny"
          ? undefined
          : destructiveCommandRequest(request, tools.destructiveCommandPatterns ?? [], context);
      const destructivePolicy = tools.destructiveCommands ?? "ask";
      if (destructive !== undefined && destructivePolicy === "deny") {
        return { ruling: "denied", reason: `tools.destructiveCommands=deny: ${destructive}` };
      }
      // Under an asking terminal the question is asked anyway, as before.
      if (destructive !== undefined && destructivePolicy === "ask" && tools.terminalPolicy === "allow") {
        return { ruling: "needs_confirmation", reason: `tools.destructiveCommands=ask: ${destructive}` };
      }
      return ruling(tools.terminalPolicy, "terminalPolicy");
    }
    return ruling(tools.fileWritesPolicy, "fileWritesPolicy");
  };
}

/** One admission policy value, reported with the field that decided it. */
function ruling(policy: AdmissionPolicy, key: keyof ToolsConfig): PolicyDecision {
  switch (policy) {
    case "allow":
      return { ruling: "allowed", reason: `tools.${key}=allow` };
    case "deny":
      return { ruling: "denied", reason: `tools.${key}=deny` };
    default:
      return { ruling: "needs_confirmation", reason: `tools.${key}=ask` };
  }
}
