import { describe, expect, it } from "vitest";
import { CliUsageError, cliEnv, parseCliOptions } from "../src/options.js";

describe("cli options", () => {
  it("takes no flags at all by default", () => {
    expect(parseCliOptions([])).toEqual({ help: false });
    expect(cliEnv(parseCliOptions([]), { LOCALHARNESS_PROFILE: "short8k" })).toEqual({
      LOCALHARNESS_PROFILE: "short8k",
    });
  });

  it("turns --record and --no-record into LOCALHARNESS_RECORDING for this session", () => {
    expect(cliEnv(parseCliOptions(["--no-record"]), { LOCALHARNESS_RECORDING: "on" }).LOCALHARNESS_RECORDING).toBe("off");
    expect(cliEnv(parseCliOptions(["--record"]), {}).LOCALHARNESS_RECORDING).toBe("on");
    expect(cliEnv(parseCliOptions([]), {}).LOCALHARNESS_RECORDING).toBeUndefined();
    expect(parseCliOptions(["run", "--input", "p.txt", "--format", "jsonl", "--no-record"]).record).toBe(false);
    expect(() => parseCliOptions(["--record", "--no-record"])).toThrow(/exclude each other/);
  });

  it("turns the mirror flags into the environment the host reads", () => {
    const options = parseCliOptions([
      "--mirror-to",
      "http://pi.local:8080",
      "--mirror-token-file",
      "/home/me/.localharness/mirror.token",
      "--mirror-host",
      "laptop",
      "--mirror-redact",
    ]);
    expect(options.mirrorTo).toBe("http://pi.local:8080");
    expect(options.mirrorTokenFile).toBe("/home/me/.localharness/mirror.token");
    expect(options.mirrorHost).toBe("laptop");
    expect(options.mirrorRedact).toBe(true);
    expect(cliEnv(options, {})).toMatchObject({
      LOCALHARNESS_MIRROR_URL: "http://pi.local:8080",
      LOCALHARNESS_MIRROR_TOKEN_FILE: "/home/me/.localharness/mirror.token",
      LOCALHARNESS_MIRROR_HOST: "laptop",
      LOCALHARNESS_MIRROR_REDACT: "on",
    });
  });

  it("leaves the mirror environment alone when no flag was given", () => {
    // The environment is the other way to ask, and it must survive the flags.
    const env = { LOCALHARNESS_MIRROR_URL: "http://pi.local:8080" };
    expect(cliEnv(parseCliOptions([]), env)).toEqual(env);
    expect(parseCliOptions([])).toEqual({ help: false });
  });

  it("takes --no-mirror alone, without a value, and keeps it out of the environment", () => {
    const options = parseCliOptions(["--no-mirror"]);
    expect(options).toEqual({ help: false, noMirror: true });
    // The environment stays as it is: /mirror on still offers its hub.
    const env = { LOCALHARNESS_MIRROR_URL: "http://pi.local:8080" };
    expect(cliEnv(options, env)).toEqual(env);
    expect(() => parseCliOptions(["--no-mirror=yes"])).toThrow(/takes no value/);
    expect(() => parseCliOptions(["--no-mirror", "--mirror-to", "http://hub.example"])).toThrow(/--no-mirror excludes/);
    expect(() => parseCliOptions(["--mirror-redact", "--no-mirror"])).toThrow(/--no-mirror excludes/);
    expect(() => parseCliOptions(["run", "--input", "p.txt", "--format", "jsonl", "--no-mirror"])).toThrow(
      /valid only for an interactive session/,
    );
  });

  it("accepts --mirror-to= and refuses an empty or missing value", () => {
    expect(parseCliOptions(["--mirror-to=http://hub.example:8080"]).mirrorTo).toBe("http://hub.example:8080");
    expect(() => parseCliOptions(["--mirror-to"])).toThrow(/--mirror-to requires a value/);
    expect(() => parseCliOptions(["--mirror-to", "--mirror-redact"])).toThrow(/--mirror-to requires a value/);
    expect(() => parseCliOptions(["--mirror-token-file="])).toThrow(/--mirror-token-file requires a value/);
    expect(() => parseCliOptions(["--mirror-redact=on"])).toThrow(/takes no value/);
    expect(() => parseCliOptions(["--mirror-nope"])).toThrow(/unknown option --mirror-nope/);
  });

  it("refuses the mirror flags with run, which writes no transcript to copy", () => {
    const run = ["run", "--input", "p.txt", "--format", "jsonl"];
    expect(() => parseCliOptions([...run, "--mirror-to", "http://hub.example:8080"])).toThrow(
      /valid only for an interactive session/,
    );
    expect(() => parseCliOptions([...run, "--mirror-redact"])).toThrow(/valid only for an interactive session/);
  });

  it("lets --profile win over LOCALHARNESS_PROFILE", () => {
    const options = parseCliOptions(["--profile", "qwen-cloud"]);
    expect(options.profile).toBe("qwen-cloud");
    expect(
      cliEnv(options, { LOCALHARNESS_PROFILE: "short8k", LOCALHARNESS_CONFIG: "c.yaml" }),
    ).toEqual({ LOCALHARNESS_PROFILE: "qwen-cloud", LOCALHARNESS_CONFIG: "c.yaml" });
  });

  it("accepts the --profile=name spelling", () => {
    expect(parseCliOptions(["--profile=default"]).profile).toBe("default");
  });

  it("refuses a --profile without a value instead of taking the next flag", () => {
    expect(() => parseCliOptions(["--profile"])).toThrow(CliUsageError);
    expect(() => parseCliOptions(["--profile", "--help"])).toThrow(/requires a profile name/);
    expect(() => parseCliOptions(["--profile="])).toThrow(/requires a profile name/);
  });

  it("accepts one workspace and refuses unknown flags or extra positionals", () => {
    expect(() => parseCliOptions(["--porfile", "x"])).toThrow(/unknown option --porfile/);
    expect(parseCliOptions(["project"])).toEqual({ help: false, workspace: "project" });
    expect(() => parseCliOptions(["project", "other"])).toThrow(/only one workspace/u);
    expect(cliEnv(parseCliOptions(["project"]), {})).toEqual({
      LOCALHARNESS_WORKSPACE: "project",
    });
  });

  it("reports --help wherever it appears", () => {
    expect(parseCliOptions(["--help"])).toEqual({ help: true });
    expect(parseCliOptions(["--version"])).toEqual({ help: false, version: true });
    expect(parseCliOptions(["--profile", "x", "-h"])).toEqual({ help: true });
  });

  it("parses the non-interactive JSONL runner without changing the interactive defaults", () => {
    expect(
      parseCliOptions([
        "run",
        "--profile",
        "local",
        "--input",
        "prompt.txt",
        "--format",
        "jsonl",
        "--transcript",
        "run.jsonl",
        "--artifacts",
        "artifacts",
        "--timeout-ms",
        "5000",
      ]),
    ).toEqual({
      command: "run",
      profile: "local",
      help: false,
      input: "prompt.txt",
      format: "jsonl",
      transcript: "run.jsonl",
      artifacts: "artifacts",
      timeoutMs: 5000,
    });
  });

  it("fails closed on incomplete headless invocations", () => {
    expect(() => parseCliOptions(["run", "--input", "prompt.txt"])).toThrow(/--format jsonl/);
    expect(() => parseCliOptions(["run", "--format", "jsonl"])).toThrow(/--input/);
    expect(() => parseCliOptions(["run", "--input", "prompt.txt", "--format", "text"])).toThrow(/only jsonl/);
    expect(() => parseCliOptions(["run", "--input", "prompt.txt", "--format", "jsonl", "--timeout-ms", "0"])).toThrow(/positive integer/);
  });
});

describe("memory command", () => {
  it("parses import, list and index with their options", () => {
    expect(parseCliOptions(["memory", "list", "--db", "/m.db"]).memoryCommand).toEqual({
      command: "memory", subcommand: "list", db: "/m.db", global: false,
    });
    expect(parseCliOptions(["memory", "import", "./mem", "--global", "--kind", "reference"]).memoryCommand).toMatchObject({
      subcommand: "import", directory: "./mem", global: true, kind: "reference",
    });
    expect(parseCliOptions(["memory", "list", "--profile", "local"]).memoryCommand).toMatchObject({ subcommand: "list", profile: "local" });
    expect(parseCliOptions(["memory", "index", "--workspace", "/w"]).memoryCommand).toMatchObject({ subcommand: "index", workspace: "/w" });
  });

  it("refuses what does not belong", () => {
    expect(() => parseCliOptions(["memory"])).toThrow(CliUsageError);
    expect(() => parseCliOptions(["memory", "import"])).toThrow(/requires a directory/);
    // Each device keeps its own memory: there is no server to start.
    expect(() => parseCliOptions(["memory", "serve"])).toThrow(/import, list or index/);
    expect(() => parseCliOptions(["memory", "list", "--port", "1"])).toThrow(/unknown option --port/);
    expect(() => parseCliOptions(["memory", "import", "d", "--kind", "session"])).toThrow(/--kind accepts/);
  });
});
