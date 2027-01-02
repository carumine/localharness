import { expect, it, vi } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import { ContextHandoffController } from "../src/turn/contextHandoff.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator } from "../src/orchestrator.js";

const summary = "Goal: finish the original task.\nNext: verify the remaining work.";

const usage = { used: 19000, contextSize: 32768 };
const compose = (c: ContextHandoffController) => c.compose(summary, usage, undefined, undefined, { style: "compact" });
function finish(t: Transcript, id: string, changes: {path: string; operation: "update" | "delete"}[] = [], status: "succeeded" | "failed" = "succeeded", observed = false) {
  const common = {
    observations: [{timestamp:"t",source:"stdout" as const,message:status === "failed" ? "FAIL race.test.ts: stale response" : "12 tests passed"}],
    changedPaths: changes.map(c => ({...c, expectedKind:"file" as const})),
    ...(observed ? { changedPathsOrigin: "observed" as const } : {}),
  };
  t.append({ type: "tool_call_finished", callId: id, outcome: status === "failed"
    ? {...common,status,error:{code:"TOOL_EXECUTION_FAILED",message:"exit code 1 observed"}}
    : {...common,status,verification:{status:"success",details:"exit code 0 observed"}} });
}
function command(t: Transcript, id: string, cmd: string, failed = false) {
  t.append({type:"tool_call_proposed",request:{callId:id,name:"run_command",arguments:{command:cmd}}});
  finish(t, id, [], failed ? "failed" : "succeeded");
}

it("carries failed verification after unrelated reads, with its observed status", () => {
  const t = new Transcript(); command(t, "test", "npm test", true);
  t.append({type:"tool_call_proposed",request:{callId:"read",name:"read_file",arguments:{path:"README.md"}}});
  finish(t, "read");
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  const note = compose(c);
  expect(note).toContain('"command":"npm test"');
  expect(note).toContain('"status":"failed"');
  expect(note).toContain("FAIL race.test.ts: stale response");
  expect(note).toContain('"workspaceChangedAfter":false');
});

it("marks an earlier test result stale after a later observed edit even on a failed command", () => {
  const t = new Transcript(); command(t, "test", "npm test");
  finish(t, "edit", [{path:"src/pool.ts",operation:"update"}], "failed", true);
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  expect(compose(c)).toContain('"workspaceChangedAfter":true');
});

it("carries policy denial as a cancelled command rather than a successful verification", () => {
  const t = new Transcript();
  t.append({type:"tool_call_proposed",request:{callId:"denied",name:"run_command",arguments:{command:"restricted-check"}}});
  t.append({type:"tool_call_finished",callId:"denied",outcome:{status:"cancelled",observations:[],changedPaths:[],error:{code:"POLICY_DENIED",message:"not permitted"}}});
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  expect(compose(c)).toContain('"status":"cancelled"');
  expect(compose(c)).toContain("POLICY_DENIED: not permitted");
});

it("bounds command history and preserves it through resumed compaction without claiming freshness", () => {
  const t = new Transcript();
  for (let i=0; i<5; i++) command(t, String(i), `check-${i}`);
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  const note = compose(c);
  expect(note).not.toContain('"command":"check-0"');
  expect(note).not.toContain('"command":"check-1"');
  expect(note).toContain('"command":"check-4"');
  const resumed = new ContextHandoffController({triggerRatio:.75}, [{role:"user",content:note}]);
  expect(compose(resumed)).toContain('"command":"check-4"');
  expect(compose(resumed)).toContain('"workspaceChangedAfter":true');
});

it("keeps the last three failed commands and the last exit-zero command", () => {
  const t = new Transcript();
  command(t, "ok", "npm test");
  for (let index = 1; index <= 3; index += 1) {
    command(t, `bad-${index}`, `npm test -- --broken-${index}`, true);
  }
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  const note = compose(c);
  const records = note.split("\n").filter((line) => line.startsWith("- {"));

  expect(records).toHaveLength(4);
  for (const command of ["npm test", "npm test -- --broken-1", "npm test -- --broken-2", "npm test -- --broken-3"]) {
    expect(note).toContain(`"command":"${command}"`);
  }
  expect(records.find((line) => line.includes('"command":"npm test"'))).toContain('"exitCode":0');
  const failed = records.filter((line) => line.includes('"status":"failed"'));
  expect(failed).toHaveLength(3);
  for (const record of failed) {
    expect(record).not.toContain('"changedAfter"');
    expect(record).not.toContain('"unchangedAfter"');
  }

  const resumed = new ContextHandoffController({triggerRatio:.75}, [{role:"user",content:note}]);
  const carried = compose(resumed);
  const carriedRecords = carried.split("\n").filter((line) => line.startsWith("- {"));
  expect(carriedRecords).toHaveLength(4);
  for (const command of ["npm test", "npm test -- --broken-1", "npm test -- --broken-2", "npm test -- --broken-3"]) {
    expect(carried).toContain(`"command":"${command}"`);
  }
});

it("restores changed source before more recent read-only files and excludes later deletions", () => {
  const t = new Transcript(); finish(t, "edit", [{path:"src/target.ts",operation:"update"}]);
  for (const path of ["README.md", "package.json", "schema.sql", "compose.yaml", "fixture.txt"]) {
    t.append({type:"tool_call_proposed",request:{callId:path,name:"read_file",arguments:{path}}});
    finish(t, path);
  }
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  expect(c.recentFiles()[0]).toBe("src/target.ts");
  finish(t, "delete", [{path:"src/target.ts",operation:"delete"}], "succeeded", true);
  c.collect(t.all());
  expect(c.recentFiles()).not.toContain("src/target.ts");
});

it("uses seeded verified changes as restore candidates after resuming a compacted chat", () => {
  const t = new Transcript(); finish(t, "edit", [{path:"src/target.ts",operation:"update"}]);
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  const resumed = new ContextHandoffController({triggerRatio:.75}, [{role:"user",content:compose(c)}]);
  expect(resumed.recentFiles()).toContain("src/target.ts");
});

it("carries exit-zero commands and later file facts with the original instructions", () => {
  const t = new Transcript();
  finish(t, "before", [{path:"src/before.ts",operation:"update"}]);
  command(t, "ok", "npm test");
  t.append({type:"tool_call_proposed",request:{callId:"read",name:"read_file",arguments:{path:"src/read.ts"}}});
  finish(t, "read");
  command(t, "bad", "npm test -- --broken", true);
  finish(t, "after", [{path:"src/after.ts",operation:"update"}]);
  const c = new ContextHandoffController({triggerRatio:.75}); c.collect(t.all());
  const note = compose(c);

  expect(note).toContain('"command":"npm test"');
  expect(note).toContain('"exitCode":0');
  expect(note).toContain('"changedAfter":["src/after.ts"]');
  expect(note).toContain('"unchangedAfter":["src/before.ts","src/read.ts"]');
  expect(note).toContain('"command":"npm test -- --broken"');
  expect(note).toContain("Any other file has to be read again before you change it");
  expect(note).toContain("Carry on from the next step in the summary.");

  const resumed = new ContextHandoffController({triggerRatio:.75}, [{role:"user",content:note}]);
  const carried = compose(resumed);
  expect(carried).toContain('"changedAfter":["src/after.ts"]');
  expect(carried).toContain('"unchangedAfter":["src/before.ts","src/read.ts"]');
});

it("declines a 16K replacement with large tool schemas without losing old history", async () => {
  const responses = ["original answer", "Goal: " + "detail ".repeat(1800) + "\nNext: finish", "continued"];
  const sent: ChatMessage[][] = [];
  const generate = vi.fn(async (messages: readonly ChatMessage[]) => {
    sent.push(structuredClone([...messages]));
    return { message: {role:"assistant" as const,content:responses.shift()!},
      finishReason:"stop",metrics:{promptTokens:100,completionTokens:0} };
  });
  const t = new Transcript();
  const tool = {spec:{name:"probe",description:"schema".repeat(1750),parameters:{type:"object",properties:{}},readonly:true},async execute(){return {observations:[],changedPaths:[]}},async verify(){return {status:"success" as const,details:"ok"}}};
  const o = new TurnOrchestrator({generate,tools:[tool],transcript:t,systemMessage:"rules",getContextSize:()=>16384});
  await o.runTurn("work");
  expect((await o.compact()).compacted).toBe(false);
  await o.runTurn("continue");
  expect(JSON.stringify(sent.at(-1))).toContain("original answer");
  expect(t.all().filter(e=>e.type==="context_handoff")).toHaveLength(0);
});
