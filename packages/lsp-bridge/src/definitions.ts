import type { ToolSpec } from "@localharness/protocol";
import type { LspOperation } from "./types.js";

/**
 * Shared result-interpretation note for provider-backed operations. It ships
 * inside the tool description because the MODEL is the consumer: without it,
 * an empty item list reads as "the symbol has no definition" even when no
 * provider was installed to answer at all.
 */
const PROVIDER_NOTE =
  ' If providerState is "unknown" no language provider answered: an empty result is NOT proof of absence.';

const positionProperties = {
  file: {
    type: "string",
    description: "Workspace-relative source file path.",
  },
  line: {
    type: "integer",
    minimum: 0,
    description: "Zero-based line number.",
  },
  character: {
    type: "integer",
    minimum: 0,
    description: "Zero-based UTF-16 character offset.",
  },
  max_results: {
    type: "integer",
    minimum: 1,
    maximum: 200,
    description: "Maximum returned items (default 50, hard cap 200).",
  },
} as const;

export const LSP_TOOLS = {
  get_definition: {
    name: "get_definition",
    description:
      "Find definitions at an exact position using the active language provider. Returns bounded workspace-relative locations." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: positionProperties,
      required: ["file", "line", "character"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_references: {
    name: "get_references",
    description:
      "Find workspace references at an exact position using the active language provider. Results are bounded; inspect total and truncated." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: positionProperties,
      required: ["file", "line", "character"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_symbols: {
    name: "get_symbols",
    description:
      "Return the document outline from the active language provider for a workspace-relative file." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: {
        file: positionProperties.file,
        max_results: positionProperties.max_results,
      },
      required: ["file"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_diagnostics: {
    name: "get_diagnostics",
    description:
      "Return the current diagnostics snapshot for a workspace-relative file. An empty result is a valid success.",
    parameters: {
      type: "object",
      properties: {
        file: positionProperties.file,
        max_results: positionProperties.max_results,
      },
      required: ["file"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_hover: {
    name: "get_hover",
    description:
      "Return the language provider's hover (type signature and documentation) at an exact position. Use it to learn a symbol's type before editing code that uses it." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: positionProperties,
      required: ["file", "line", "character"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_implementations: {
    name: "get_implementations",
    description:
      "Find implementations of the interface/abstract symbol at an exact position using the active language provider. Returns bounded workspace-relative locations." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: positionProperties,
      required: ["file", "line", "character"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_type_definition: {
    name: "get_type_definition",
    description:
      "Find the definition of the TYPE of the symbol at an exact position (not the symbol itself). Returns bounded workspace-relative locations." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: positionProperties,
      required: ["file", "line", "character"],
      additionalProperties: false,
    },
    readonly: true,
  },
  get_workspace_symbols: {
    name: "get_workspace_symbols",
    description:
      "Search symbols by name across the whole workspace using the active language providers. Use this to locate a declaration when you do not know its file." +
      PROVIDER_NOTE,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Symbol name or fuzzy fragment to search for.",
        },
        max_results: positionProperties.max_results,
      },
      required: ["query"],
      additionalProperties: false,
    },
    readonly: true,
  },
} satisfies Record<LspOperation, ToolSpec>;

export const allLspToolSpecs: readonly ToolSpec[] = Object.values(LSP_TOOLS);

export const RENAME_SYMBOL_TOOL: ToolSpec = {
  name: "rename_symbol",
  description:
    "Rename the symbol at an exact source position using VS Code's active language provider. The provider's complete workspace edit is validated and applied as one bounded all-or-nothing transaction, then shown in one Accept/Undo review card. Requires clean saved buffers; use get_references first when you need to inspect impact.",
  parameters: {
    type: "object",
    properties: {
      file: positionProperties.file,
      line: positionProperties.line,
      character: positionProperties.character,
      new_name: {
        type: "string",
        minLength: 1,
        maxLength: 256,
        description: "New identifier text. The language provider validates it.",
      },
    },
    required: ["file", "line", "character", "new_name"],
    additionalProperties: false,
  },
  readonly: false,
};
