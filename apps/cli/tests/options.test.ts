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

  it("accepts and ignores every retired sender option", () => {
    const options = parseCliOptions([
      "--mirror-to",
      "https://hub.example",
      "--mirror-token-file",
      "/token",
      "--mirror-host",
      "host-a",
      "--mirror-redact",
      "--no-mirror",
    ]);
    expect(options).toEqual({
      help: false,
      retiredOptions: [
        "--mirror-to",
        "--mirror-token-file",
        "--mirror-host",
        "--mirror-redact",
        "--no-mirror",
      ],
    });
    expect(cliEnv(options, {})).toEqual({});
  });

  it("consumes a separate value for every retired value option", () => {
    const cases = [
      ["--mirror-to", "https://hub.example"],
      ["--mirror-token-file", "token.txt"],
      ["--mirror-host", "host-a"],
    ] as const;
    for (const [name, value] of cases) {
      expect(parseCliOptions([name, value])).toEqual({
        help: false,
        retiredOptions: [name],
      });
    }
  });

  it("removes only an attached value and leaves the next positional", () => {
    for (const name of ["--mirror-to", "--mirror-token-file", "--mirror-host"]) {
      expect(parseCliOptions([`${name}=value`, "project"])).toEqual({
        help: false,
        workspace: "project",
        retiredOptions: [name],
      });
    }
  });

  it("handles a missing value and flags without values without taking another token", () => {
    for (const name of ["--mirror-to", "--mirror-token-file", "--mirror-host"]) {
      expect(parseCliOptions([name])).toEqual({ help: false, retiredOptions: [name] });
      expect(parseCliOptions([name, "--help"])).toEqual({
        help: true,
        retiredOptions: [name],
      });
    }
    for (const name of ["--mirror-redact", "--no-mirror"]) {
      expect(parseCliOptions([name, "project"])).toEqual({
        help: false,
        workspace: "project",
        retiredOptions: [name],
      });
      expect(parseCliOptions([`${name}=on`])).toEqual({
        help: false,
        retiredOptions: [name],
      });
    }
  });

  it("applies the same extraction rule before run", () => {
    const runArgs = ["run", "--input", "p.txt", "--format", "jsonl"] as const;
    for (const retired of [
      ["--mirror-to", "https://hub.example"],
      ["--mirror-to=https://hub.example"],
    ]) {
      expect(parseCliOptions([...retired, ...runArgs])).toMatchObject({
        command: "run",
        input: "p.txt",
        format: "jsonl",
        retiredOptions: ["--mirror-to"],
      });
    }
  });

  it("accepts retired options in run without changing the run", () => {
    const options = parseCliOptions([
      "run",
      "--input",
      "p.txt",
      "--format",
      "jsonl",
      "--mirror-to=http://hub.example:8080",
      "--mirror-token-file=/tmp/token",
      "--mirror-host=host-a",
      "--mirror-redact=on",
      "--no-mirror=yes",
    ]);
    expect(options).toMatchObject({
      command: "run",
      input: "p.txt",
      format: "jsonl",
      retiredOptions: [
        "--mirror-to",
        "--mirror-token-file",
        "--mirror-host",
        "--mirror-redact",
        "--no-mirror",
      ],
    });
  });

  it("ignores old environment variables but still rejects unknown flags", () => {
    const env = { LOCALHARNESS_MIRROR_URL: "https://hub.example" };
    expect(cliEnv(parseCliOptions([]), env)).toEqual(env);
    expect(parseCliOptions([])).toEqual({ help: false });
    expect(() => parseCliOptions(["--mirror-nope"])).toThrow(/unknown option --mirror-nope/);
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
  it("parses import and list with their options", () => {
    expect(parseCliOptions(["memory", "list", "--db", "/m.db"]).memoryCommand).toEqual({
      command: "memory", subcommand: "list", db: "/m.db", global: false,
    });
    expect(parseCliOptions(["memory", "import", "./mem", "--global", "--kind", "reference"]).memoryCommand).toMatchObject({
      subcommand: "import", directory: "./mem", global: true, kind: "reference",
    });
    expect(parseCliOptions(["memory", "list", "--profile", "local"]).memoryCommand).toMatchObject({ subcommand: "list", profile: "local" });
  });

  it("refuses what does not belong", () => {
    expect(() => parseCliOptions(["memory"])).toThrow(CliUsageError);
    expect(() => parseCliOptions(["memory", "import"])).toThrow(/requires a directory/);
    // Each device keeps its own memory: there is no server to start.
    expect(() => parseCliOptions(["memory", "serve"])).toThrow(/import or list/u);
    expect(() => parseCliOptions(["memory", "index", "--workspace", "/w"])).toThrow(/import or list/u);
    expect(() => parseCliOptions(["memory", "list", "--port", "1"])).toThrow(/unknown option --port/);
    expect(() => parseCliOptions(["memory", "import", "d", "--kind", "session"])).toThrow(/--kind accepts/);
  });
});
