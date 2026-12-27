/** Explain once which retired settings were ignored while loading settings. */
export function retiredKeysNotice(
  config: { retiredKeys?: readonly string[] },
): string | undefined {
  const retiredKeys = config.retiredKeys;
  if (retiredKeys === undefined || retiredKeys.length === 0) {
    return undefined;
  }
  return `Configuration: ${retiredKeys.length} settings are no longer needed and are ignored (${retiredKeys.join(", ")}); you can delete them.`;
}
