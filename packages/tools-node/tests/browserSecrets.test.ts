/** Secrets: names only for the model, a private file, E2E_* variables, a mask that is idempotent. */

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDotenv, redactUrl, SecretStore, secretNamesSync } from "../src/browser/secrets.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("secrets", () => {
  it("parses dotenv lines without keeping comments or malformed names", () => {
    expect([...parseDotenv('# c\nE2E_USER=mario\nexport E2E_PASSWORD="Fake pass 1"\n1BAD=x\nnoequals\nE2E_X=\'q\'\n')]).toEqual([
      ["E2E_USER", "mario"],
      ["E2E_PASSWORD", "Fake pass 1"],
      ["E2E_X", "q"],
    ]);
  });

  it("reads a private file and refuses one other users can read", async () => {
    dir = await mkdtemp(join(tmpdir(), "lh-secrets-"));
    const file = join(dir, "browser.env");
    await writeFile(file, "E2E_PASSWORD=Fake-Secret-123\n");
    await chmod(file, 0o644);
    if (process.platform !== "win32") {
      await expect(SecretStore.load({ secretsFile: file, env: {} })).rejects.toMatchObject({ code: "SECRETS_FILE" });
    }
    await chmod(file, 0o600);
    const store = await SecretStore.load({ secretsFile: file, env: {} });
    expect(store.names()).toEqual(["E2E_PASSWORD"]);
    expect(store.value("E2E_PASSWORD")).toBe("Fake-Secret-123");
    expect(secretNamesSync(file, {})).toEqual(["E2E_PASSWORD"]);
    await expect(SecretStore.load({ secretsFile: join(dir, "missing.env"), env: {} })).rejects.toMatchObject({ code: "SECRETS_FILE" });
  });

  it("takes from the environment only E2E_* names that are sensitive", async () => {
    const store = await SecretStore.load({
      env: { E2E_PASSWORD: "Fake-Env-999", E2E_BASE_URL: "http://x", ANTHROPIC_API_KEY: "sk-fake-key-1234567890", E2E_TOKEN: "" },
    });
    expect(store.names()).toEqual(["E2E_PASSWORD"]);
    expect(() => store.value("ANTHROPIC_API_KEY")).toThrow(/known: E2E_PASSWORD/);
  });

  it("masks every value, its URL-encoded form, and stays the same when applied twice", () => {
    const store = SecretStore.fromEntries([
      ["E2E_PASSWORD", "Fake pass&1"],
      ["E2E_PIN", "1234"],
    ]);
    const once = store.mask("typed Fake pass&1 then Fake%20pass%261, pin 1234");
    expect(once).toBe("typed [secret:E2E_PASSWORD] then [secret:E2E_PASSWORD], pin 1234");
    expect(store.mask(once)).toBe(once);
  });

  it("reduces query strings to a count", () => {
    expect(redactUrl("http://sso/realms/x/auth?client_id=a&code=b&state=c")).toBe("http://sso/realms/x/auth?[3 parameters]");
    expect(redactUrl("http://app/cases#token=abc")).toBe("http://app/cases#[fragment]");
    expect(redactUrl("http://app/cases")).toBe("http://app/cases");
  });
});
