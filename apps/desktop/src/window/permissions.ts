/**
 * What the renderer may ask the operating system for: audio capture and writing
 * to the clipboard, on this process's own origin, and nothing else ever.
 *
 * Electron's built-in behaviour is to GRANT permission requests when no handler
 * is installed. For a window that renders model output and tool output that is
 * the wrong default, and until the microphone arrived it was also invisible —
 * nothing in the page asked for a permission, so nothing revealed that anything
 * would have been granted. Adding a microphone means the question is now real,
 * so the answer is written down here instead of inherited.
 *
 * Writing to the clipboard joined the list with the copy buttons on answers and
 * code blocks. Only writing: reading the clipboard would let whatever the page
 * renders see whatever was copied elsewhere, and nothing here needs that.
 *
 * The decision is a pure function of the request so it can be tested without an
 * Electron window: the shell normalises Electron's two different detail shapes
 * into `PermissionQuery` and asks.
 */

export interface PermissionQuery {
  /** Electron's permission name, e.g. "media", "geolocation", "notifications". */
  permission: string;
  /** Origin or URL the renderer made the request from, when Electron reports one. */
  requestingOrigin?: string;
  /** Capture kinds asked for, normalised to a list; "unknown" when unreported. */
  mediaTypes: readonly string[];
}

/** Electron's name for `navigator.clipboard.writeText`. */
const CLIPBOARD_WRITE = "clipboard-sanitized-write";

/**
 * Whether two origins are the same, comparing parsed origins rather than text.
 *
 * The server's origin and the requesting URL are both strings the shell holds,
 * but a prefix or equality test on them would accept
 * `http://127.0.0.1:4317.evil.test`, and the desktop host's port changes with
 * every session, so this is compared rather than assumed.
 */
function sameOrigin(candidate: string | undefined, origin: string | undefined): boolean {
  if (!candidate || !origin) return false;
  try {
    return new URL(candidate).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/**
 * The gate: what actually starts a capture.
 *
 * Audio only, and only when Electron says which kinds are wanted. A request
 * that does not name its media types can be a camera request, and this app has
 * no use for a camera — so absence is refused rather than read as audio.
 */
export function allowPermissionRequest(
  query: PermissionQuery,
  serverOrigin: string | undefined,
): boolean {
  if (!sameOrigin(query.requestingOrigin, serverOrigin)) return false;
  if (query.permission === CLIPBOARD_WRITE) return true;
  if (query.permission !== "media") return false;
  return query.mediaTypes.length > 0 && query.mediaTypes.every((type) => type === "audio");
}

/**
 * The advisory answer: what `navigator.permissions.query` and device
 * enumeration are told.
 *
 * Deliberately one step looser than the gate above, and safe to be: Electron
 * reports "unknown" here in the paths that do not name a capture kind, while
 * every capture that actually starts still has to pass
 * `allowPermissionRequest`. Refusing "unknown" here would have made a device
 * list come back empty on some Electron versions while the microphone itself
 * worked — a page that believes there is no microphone does not offer to
 * record with one.
 */
export function allowPermissionCheck(
  query: PermissionQuery,
  serverOrigin: string | undefined,
): boolean {
  if (!sameOrigin(query.requestingOrigin, serverOrigin)) return false;
  if (query.permission === CLIPBOARD_WRITE) return true;
  if (query.permission !== "media") return false;
  if (query.mediaTypes.length === 0) return false;
  return query.mediaTypes.every((type) => type === "audio" || type === "unknown");
}
