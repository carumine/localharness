/**
 * The validation vocabulary every section is built from. Each reader accepts
 * only its exact type — no truthy coercion, no "close enough" strings — because
 * a config field that silently reads as something else changes safety policy or
 * model behavior without telling the user.
 */

export class ConfigError extends Error {
  /** Mark validation failures so application hosts can present them distinctly. */
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Open one section and reject unknown keys in a single step, so a section can
 * never be read without also being checked for typos. `path` defaults to `key`
 * and is given explicitly for nested sections (e.g. "agent.selfCorrection").
 */
export function section(
  raw: Record<string, unknown>,
  key: string,
  known: readonly string[],
  path: string = key,
): Record<string, unknown> {
  const value = asSection(raw, key);
  rejectUnknownKeys(value, path, known);
  return value;
}

/**
 * Extract an optional object section while rejecting arrays and scalar values.
 * Returning a fresh empty view for absence lets field parsers apply defaults
 * without confusing a missing section with a malformed one.
 */
export function asSection(
  raw: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = raw[key];
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`"${key}" must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Fail closed on spelling mistakes and unsupported future-looking options.
 * Silently ignoring a key such as `terminalPolciy` would leave the user with a
 * different safety policy than the file appears to request.
 */
export function rejectUnknownKeys(
  section: Record<string, unknown>,
  sectionName: string,
  known: readonly string[],
): void {
  for (const key of Object.keys(section)) {
    if (!known.includes(key)) {
      throw new ConfigError(
        `unknown key "${sectionName}.${key}" (known: ${known.join(", ")})`,
      );
    }
  }
}

/** Read a non-empty optional string while preserving undefined as absence. */
export function optionalString(
  section: Record<string, unknown>,
  path: string,
  key: string,
): string | undefined {
  const value = section[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`"${path}.${key}" must be a non-empty string`);
  }
  return value;
}

/** Read an environment-variable name, never a secret value. */
export function optionalEnvironmentVariable(
  section: Record<string, unknown>,
  path: string,
  key: string,
): string | undefined {
  const value = optionalString(section, path, key);
  if (value !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
    throw new ConfigError(
      `"${path}.${key}" must be an environment variable name`,
    );
  }
  return value;
}

/**
 * Parse an optional finite-domain number and apply field-specific integer and
 * lower-bound constraints before it reaches budgets or provider requests.
 */
export function optionalNumber(
  section: Record<string, unknown>,
  path: string,
  key: string,
  options: { integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const value = section[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new ConfigError(`"${path}.${key}" must be a number`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new ConfigError(`"${path}.${key}" must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new ConfigError(`"${path}.${key}" must be >= ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new ConfigError(`"${path}.${key}" must be <= ${options.max}`);
  }
  return value;
}

/** Parse an optional boolean without accepting truthy strings or numbers. */
export function optionalBoolean(
  section: Record<string, unknown>,
  path: string,
  key: string,
): boolean | undefined {
  const value = section[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ConfigError(`"${path}.${key}" must be a boolean`);
  }
  return value;
}

/**
 * Parse an optional string constrained to a closed set of literals, so a
 * misspelled value fails at load time instead of reaching the server as a
 * field it accepts and ignores. This is the only way a security-sensitive
 * string enters the config: absence earns the documented fallback, anything
 * outside the vocabulary is rejected.
 */
export function optionalLiteral<const T extends readonly string[]>(
  section: Record<string, unknown>,
  path: string,
  key: string,
  allowed: T,
): T[number] | undefined {
  const value = section[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new ConfigError(
      `"${path}.${key}" must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as T[number];
}
