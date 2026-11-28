/**
 * Which links leave the app for the system browser.
 *
 * Answers render links, and a click on one must open it — in the user's own
 * browser, never inside this window, which is confined to the host it serves.
 * The allow-list is the same one the page applies before it draws a link:
 * web pages and mail, nothing that names a local file, a script or an
 * application protocol a model could have been talked into writing.
 */
export function externalLink(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
    return undefined;
  }
  return parsed.toString();
}
