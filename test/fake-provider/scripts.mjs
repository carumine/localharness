/**
 * Turn builders for the scripted provider.
 *
 * Every scenario that needs a model answer builds it here, so the contract
 * suite and the Extension Host E2E drive the hosts with the *same* scripted
 * behaviour instead of two hand-written variants that drift. The builders emit
 * the exact envelope the host teaches the model — a Codex patch, a JSON tool
 * argument — so a change to that grammar breaks these tests rather than
 * silently passing on a shape no real turn produces.
 */

/**
 * One plain text answer, streamed in a few deltas.
 *
 * @param {string} text
 * @param {{ chunks?: number, reasoning?: string }} [options]
 */
export function say(text, options = {}) {
  const { chunks = 3, reasoning } = options;
  const size = Math.max(1, Math.ceil(text.length / chunks));
  const pieces = [];
  for (let index = 0; index < text.length; index += size) {
    pieces.push(text.slice(index, index + size));
  }
  return {
    name: `say(${text.slice(0, 24)})`,
    text: pieces,
    ...(reasoning === undefined ? {} : { reasoning }),
    finishReason: "stop",
  };
}

/**
 * One tool call, with its arguments split across chunks: a provider is allowed
 * to fragment them and the transport has to reassemble.
 *
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ id?: string, text?: string, splitAfter?: number, reasoning?: string }} [options]
 */
export function callTool(name, args, options = {}) {
  const { id, text, splitAfter = 40, reasoning } = options;
  return {
    name: `call(${name})`,
    ...(text === undefined ? {} : { text }),
    ...(reasoning === undefined ? {} : { reasoning }),
    toolCalls: [
      {
        name,
        arguments: args,
        splitAfter,
        ...(id === undefined ? {} : { id }),
      },
    ],
    finishReason: "tool_calls",
  };
}

/** write_file that creates `path` with `lines`. */
export function writeFile(path, lines, options = {}) {
  return callTool("write_file", { path, content: `${lines.join("\n")}\n` }, options);
}

/** edit_file that rewrites one line of an existing file. */
export function editLine(path, before, after, options = {}) {
  return callTool("edit_file", { path, old_string: before, new_string: after }, options);
}

/** A generation that never ends on its own; only cancellation closes it. */
export function neverEnds(text = "working on it") {
  return { name: "hang", text, hang: true, chunkDelayMs: 5 };
}

/** An endpoint failure, as a llama-server would report it. */
export function providerFailure(status = 500, message = "internal server error") {
  return {
    name: `error(${status})`,
    status,
    body: JSON.stringify({ error: { message, type: "server_error" } }),
  };
}
