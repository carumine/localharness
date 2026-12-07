/**
 * What each host actually exposes — derived, not remembered.
 *
 * The hosts are deliberately unequal, and pretending otherwise is how a
 * product ends up with a feature that "exists" but is unreachable where the
 * user is. This module states the differences in one place and, crucially,
 * ties each claim to something checkable: the tool rows are computed from the
 * same `composeHostTools` the hosts run, and every trait names the source
 * lines that prove it, which a test re-reads (see surface.test.ts).
 *
 * A trait table maintained by hand would rot exactly like the hand-written
 * tool counts did. The evidence fields are what keep this one honest.
 */

import type { LocalHarnessConfig } from "@localharness/core";
import type { LspBridge } from "@localharness/lsp-bridge";
import { composeHostTools } from "./tools.js";

export type HostId = "vscode" | "cli" | "web";

export type TraitState = "yes" | "no" | "conditional";

export interface HostTrait {
  state: TraitState;
  /** Why, in the terms a reader of the matrix needs. */
  note: string;
}

/**
 * A claim is only as good as the code that backs it. `mustContain` and
 * `mustNotContain` are checked against the named host source file, so a host
 * that gains or loses a capability breaks the matrix instead of silently
 * contradicting it.
 */
export interface TraitEvidence {
  file: string;
  mustContain?: readonly string[];
  mustNotContain?: readonly string[];
}

export interface HostCapability {
  id: string;
  /** What the capability means, written once for every host. */
  meaning: string;
  byHost: Record<HostId, HostTrait>;
  evidence: Partial<Record<HostId, TraitEvidence>>;
}

export const HOST_LABELS: Record<HostId, string> = {
  vscode: "VS Code",
  cli: "CLI",
  web: "Web UI",
};

export const HOST_CAPABILITIES: readonly HostCapability[] = [
  {
    id: "semantic_navigation",
    meaning:
      "Definitions, references and diagnostics from a real language provider.",
    byHost: {
      vscode: { state: "yes", note: "native: the editor's installed providers" },
      cli: {
        state: "conditional",
        note: "stdio language servers declared in configuration",
      },
      web: {
        state: "conditional",
        note: "stdio language servers declared in configuration",
      },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/chat/session.ts", mustContain: ["lspBridge"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["connectLspServers"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["connectLspServers"] },
    },
  },
  {
    id: "rename_symbol",
    meaning: "Provider-planned rename, applied as one verified transaction.",
    byHost: {
      vscode: { state: "yes", note: "the bridge implements prepareRename" },
      cli: {
        state: "conditional",
        note: "only if the connected server supports the rename request",
      },
      web: {
        state: "conditional",
        note: "only if the connected server supports the rename request",
      },
    },
    evidence: {},
  },
  {
    id: "review_accept_undo",
    meaning:
      "A mutation is shown before it is kept, and can be undone from the host.",
    byHost: {
      vscode: { state: "yes", note: "beforeExecute captures state, reviewOutcome offers Accept/Undo" },
      cli: {
        state: "no",
        note: "no review before keeping; undo is the host commit per verified mutation (verified_mutation_commit)",
      },
      web: {
        state: "no",
        note:
          "pre-execution approval, no review before keeping; reviewOutcome only records the change journal, " +
          "so a client lists each verified change afterwards and can undo the newest (GET /api/changes)",
      },
    },
    evidence: {
      vscode: {
        file: "apps/vscode-extension/src/chat/session.ts",
        mustContain: ["beforeExecute", "reviewOutcome"],
      },
      cli: { file: "apps/cli/src/app.ts", mustNotContain: ["reviewOutcome"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["this.changeJournal.record("] },
    },
  },
  {
    id: "verified_mutation_commit",
    meaning:
      "After a verified mutation the host commits the declared changed paths on a dedicated branch (localharness/auto), so the CLI can undo it conditionally. The user's branch, index and HEAD are never touched.",
    byHost: {
      vscode: {
        state: "no",
        note: "deliberate: Accept/Undo review already covers undo; no auto-commit",
      },
      cli: {
        state: "yes",
        note: "composeHostTools wraps edit_file, write_file, delete_file and rename_symbol; /undo restores the parent state",
      },
      web: {
        state: "yes",
        note: "composeHostTools wraps every verified mutation on the dedicated LocalHarness ref",
      },
    },
    evidence: {
      vscode: {
        file: "apps/vscode-extension/src/chat/session.ts",
        mustNotContain: ["autoCommitVerifiedMutations"],
      },
      cli: {
        file: "apps/cli/src/app.ts",
        mustContain: ["autoCommitVerifiedMutations", "undoLastVerifiedMutation"],
      },
      web: {
        file: "apps/web/src/host/session.ts",
        mustContain: ["autoCommitVerifiedMutations: true"],
      },
    },
  },
  {
    id: "consent_prompt",
    meaning: "The host can ask a human before an admission-gated call runs.",
    byHost: {
      vscode: { state: "yes", note: "editor modal" },
      cli: { state: "yes", note: "terminal prompt" },
      web: { state: "yes", note: "correlated inline approval card" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/chat/session.ts", mustContain: ["confirm:"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["confirm:"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["requestTool"] },
    },
  },
  {
    id: "consult_preview",
    meaning:
      "The private consultant (consult.mode: abstract) shows the exact bytes, recipient and SHA-256 before sending, and only an explicit approval sends them; a host with no one to ask does not offer it.",
    byHost: {
      vscode: { state: "conditional", note: "read-only tab with the request, then a modal; with consult.mode: abstract" },
      cli: { state: "conditional", note: "full preview in the terminal, approved by typing send; with consult.mode: abstract (not in localharness run)" },
      web: { state: "conditional", note: "correlated preview card, send once or not at all; with consult.mode: abstract" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/chat/session.ts", mustContain: ["editorConsultApproval(", "codec(\"audit\")"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["formatConsultPreview(preview)", "codec(\"audit\")"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["requestConsult(", "codec(\"audit\")"] },
    },
  },
  {
    id: "blocking_warning_ack",
    meaning:
      "A human can accept a blocking warning so the turn may close; without it the turn ends as unresolved_warnings.",
    byHost: {
      vscode: { state: "yes", note: "the editor asks" },
      cli: { state: "yes", note: "the terminal asks" },
      web: { state: "yes", note: "a correlated warning card asks" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/chat/session.ts", mustContain: ["acknowledgeWarning:"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["acknowledgeWarning:"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["requestWarning"] },
    },
  },
  {
    id: "background_processes",
    meaning: "Long-lived watchers and servers, started and killed by the host.",
    byHost: {
      vscode: { state: "conditional", note: "config opt-in; the extension owns the manager" },
      cli: { state: "conditional", note: "config opt-in" },
      web: { state: "conditional", note: "config opt-in; closed with the web session" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/view/chatView.ts", mustContain: ["BackgroundProcessManager"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["BackgroundProcessManager"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["BackgroundProcessManager"] },
    },
  },
  {
    id: "browser_tools",
    meaning: "Model-driven tests in a local Chrome or Edge, one session per chat, closed with the chat.",
    byHost: {
      vscode: { state: "conditional", note: "config opt-in (browser:); the extension owns the session" },
      cli: { state: "conditional", note: "config opt-in (browser:); also in localharness run with browserPolicy allow" },
      web: { state: "conditional", note: "config opt-in (browser:); only in workspace mode, closed with the web session" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/view/chatView.ts", mustContain: ["BrowserSessionManager"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["BrowserSessionManager"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["BrowserSessionManager"] },
    },
  },
  {
    id: "mcp",
    meaning: "Tools served by configured MCP servers.",
    byHost: {
      vscode: { state: "conditional", note: "config opt-in" },
      cli: { state: "conditional", note: "config opt-in" },
      web: { state: "conditional", note: "config opt-in" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/view/chatView.ts", mustContain: ["connectMcpServers"] },
      cli: { file: "apps/cli/src/app.ts", mustContain: ["connectMcpServers"] },
      web: { file: "apps/web/src/host/session.ts", mustContain: ["connectMcpServers"] },
    },
  },
  {
    id: "resume_chat",
    meaning: "Reopening a stored transcript rebuilds the same history.",
    byHost: {
      vscode: { state: "yes", note: "initialHistory from the transcript" },
      // The CLI reopens a chat from disk with /resume: the
      // same rebuildConversation replay it already ran on a profile switch, with
      // disk as the source instead of the live transcript.
      cli: {
        state: "yes",
        note: "/resume reopens a stored chat; same rebuildConversation replay as profile switch",
      },
      web: {
        state: "yes",
        note: "history selection reopens and appends to the stored transcript",
      },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/chat/session.ts", mustContain: ["initialHistory"] },
      cli: {
        file: "apps/cli/src/app.ts",
        mustContain: ["chats.reopen", "rebuildOrchestrator(", "sameChatProfile(events"],
      },
      web: {
        file: "apps/web/src/host/session.ts",
        mustContain: ["resumeChat", "storage.readEvents", "rebuildConversation(events", "sameChatProfile(events"],
      },
    },
  },
  {
    id: "profile_switch_keeps_chat",
    meaning:
      "Switching profile keeps the conversation: the next message reaches the new endpoint with the whole history behind it.",
    byHost: {
      vscode: { state: "yes", note: "same transcript, history replayed" },
      cli: { state: "yes", note: "endpoint swapped in place" },
      web: { state: "yes", note: "same transcript, browser state refreshed" },
    },
    evidence: {
      vscode: { file: "apps/vscode-extension/src/view/chatView.ts", mustContain: ["switchProfileKeepingChat"] },
      cli: {
        file: "apps/cli/src/app.ts",
        mustContain: ["chats.allEvents()", "chats.appendProfile"],
      },
      web: {
        file: "apps/web/src/host/session.ts",
        mustContain: ["switchProfile", "const events = this.allEvents()"],
      },
    },
  },
   {
     id: "metrics_display",
     meaning:
       "Per-generation and session-level token accounting rendered from a single shared formatter — no surface writes its own numbers.",
     byHost: {
       vscode: { state: "yes", note: "live pills from metrics.ts; session line from sessionCost formatter" },
       cli: { state: "yes", note: "generation stats from format.ts; session line from sessionCost formatter" },
       web: { state: "yes", note: "live browser pills; session line from sessionCost formatter" },
     },
     evidence: {
       vscode: { file: "apps/vscode-extension/src/webview/metrics.ts", mustContain: ["metricPills"] },
       cli: { file: "apps/cli/src/terminal/renderer.ts", mustContain: ["renderGenerationMetrics"] },
       web: { file: "apps/web/src/host/session.ts", mustContain: ["formatSessionCost"] },
     },
   },
 ];

/**
 * Re-read every claim against the host sources. The reader is injected so the
 * same check runs from the generator script and from the test suite: one
 * implementation, two callers, no chance of the gate and the document
 * disagreeing about what counts as proof.
 *
 * Returns the problems, empty when the matrix still describes reality.
 */
export async function verifyTraitEvidence(
  readSource: (file: string) => Promise<string | undefined>,
): Promise<string[]> {
  const problems: string[] = [];
  for (const capability of HOST_CAPABILITIES) {
    for (const [host, evidence] of Object.entries(capability.evidence)) {
      const source = await readSource(evidence.file);
      if (source === undefined) {
        problems.push(
          `${capability.id}/${host}: missing evidence file ${evidence.file}`,
        );
        continue;
      }
      for (const needle of evidence.mustContain ?? []) {
        if (!source.includes(needle)) {
          problems.push(
            `${capability.id}/${host}: ${evidence.file} no longer contains ${JSON.stringify(needle)}`,
          );
        }
      }
      for (const needle of evidence.mustNotContain ?? []) {
        if (source.includes(needle)) {
          problems.push(
            `${capability.id}/${host}: ${evidence.file} now contains ${JSON.stringify(needle)}, which the matrix says it must not`,
          );
        }
      }
    }
  }
  return problems;
}

export interface HostSurfaceInput {
  host: HostId;
  config: LocalHarnessConfig;
  /** The bridge the host would really pass, when it has one. */
  lspBridge?: LspBridge;
}

export interface HostSurface {
  host: HostId;
  label: string;
  toolNames: readonly string[];
}

/**
 * The tool half of the matrix, computed by running the real composition. The
 * workspace root is a placeholder: nothing here touches the filesystem, and
 * the names are what the model would see.
 */
export function describeHostSurface(input: HostSurfaceInput): HostSurface {
  const tools = composeHostTools({
    workspaceRoot: "/workspace",
    config: input.config,
    ...(input.lspBridge ? { lspBridge: input.lspBridge } : {}),
  });
  return {
    host: input.host,
    label: HOST_LABELS[input.host],
    toolNames: tools.map((tool) => tool.spec.name),
  };
}
