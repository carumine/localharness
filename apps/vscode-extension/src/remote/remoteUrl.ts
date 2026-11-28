/**
 * The one rule about where remote mode may connect.
 *
 * `localharness.remote.url` names a `localharness-web` host. Exactly one origin
 * is accepted, and only its origin: `http:` or `https:`, a host, an optional
 * port, nothing else. Credentials in the URL, a path, a query or a fragment are
 * refused rather than dropped, because a setting that silently means something
 * other than what was typed is how a request ends up somewhere unexpected.
 * Every request the client makes is built from `origin` below, and nowhere
 * else.
 */

export interface RemoteTarget {
  /** `http://host:port` or `https://host[:port]`, with no trailing slash. */
  origin: string;
  /** `host:port` as the `Host` header carries it: what `--allowed-host` must name. */
  host: string;
  /** What the chat shows: `remote: <label>`. */
  label: string;
}

export type RemoteUrlResult =
  | { ok: true; target: RemoteTarget }
  | { ok: false; error: string };

/** Parse the setting. An empty value is not an error: it means local mode. */
export function parseRemoteUrl(value: unknown): RemoteUrlResult | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `"${raw}" is not a URL; expected http://<host>:<port>` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `only http:// and https:// are accepted, not ${url.protocol}//` };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "the URL must not carry a user name or password" };
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    return { ok: false, error: "give only the host and port, without a path, query or fragment" };
  }
  if (url.hostname === "") {
    return { ok: false, error: "the URL has no host" };
  }
  return {
    ok: true,
    target: { origin: url.origin, host: url.host, label: url.host },
  };
}

/** Which of the two places named the remote host. */
export type RemoteUrlSource = "setting" | "config.yaml";

/**
 * The remote host this window should use: `localharness.remote.url` when it is
 * set, else `remote.url` of config.yaml, else none (the local session). The
 * setting is the override; the file is where the user writes it once. The
 * source travels with the answer, because the way back to the local session is
 * different for each: clear the setting, or edit the file.
 */
export function chooseRemoteUrl(
  setting: unknown,
  fileUrl: string | undefined,
): { result: RemoteUrlResult; source: RemoteUrlSource } | undefined {
  const fromSetting = parseRemoteUrl(setting);
  if (fromSetting) return { result: fromSetting, source: "setting" };
  const fromFile = parseRemoteUrl(fileUrl);
  return fromFile ? { result: fromFile, source: "config.yaml" } : undefined;
}
