/**
 * What every LocalHarness host must do, written once.
 *
 * A scenario declares the world (workspace files, profiles, the model's
 * scripted answers), how it is driven (send, consent, Stop, profile switch,
 * profile switch) and what must be true afterwards. The postconditions are read from
 * the transcript and from the workspace — never from a host's own rendering —
 * so the same expectations apply to a terminal, a browser and an editor
 * sidebar without being rewritten three times.
 *
 * Where the hosts genuinely differ, the difference is a declared field
 * (`hosts`, `excluded`) with the reason attached. A scenario that does not
 * apply to a host says why; it never quietly passes there.
 */

import {
  callTool,
  editLine,
  neverEnds,
  providerFailure,
  say,
  writeFile as writeFileTurn,
} from "../fake-provider/scripts.mjs";
import { SENTINEL_SECRET } from "./harness/environment.mjs";

/** An Angular-shaped workspace: routes in one file, navigation in another. */
const ROUTED_WORKSPACE = {
  "src/app/routes.ts": [
    "export const routes = [",
    "  { path: 'piani', component: PianiComponent },",
    "  { path: 'accessi', component: AccessiComponent },",
    "];",
    "",
  ].join("\n"),
  "src/app/menu.ts": [
    "export function openPlans(router) {",
    "  router.navigate(['piani']);",
    "}",
    "export function openAccess(router) {",
    "  router.navigate(['accessi']);",
    "}",
    "",
  ].join("\n"),
};

export const SCENARIOS = [
  {
    id: "transcript",
    title: "the turn is persisted as an auditable transcript",
    hosts: ["cli", "web", "vscode"],
    turns: () => [say("I read the workspace and no change is needed")],
    async drive(host) {
      await host.send("tell me what you see");
    },
    expect({ events, provider, assert }) {
      const user = events.find((event) => event.type === "user_message");
      assert(user !== undefined, "no user_message was persisted");
      assert(
        String(user.text).includes("tell me what you see"),
        `the persisted user message lost the text: ${JSON.stringify(user.text)}`,
      );
      const answer = events.find((event) => event.type === "assistant_text");
      assert(answer !== undefined, "no assistant_text was persisted");
      assert(
        answer.text.includes("no change is needed"),
        `the assistant text was not persisted verbatim: ${JSON.stringify(answer.text)}`,
      );
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(stop?.reason === "completed", `turn stopped as ${stop?.reason}`);

      // The words crossed a socket: the request carries the system message and
      // the user's text, in that order.
      const chats = provider.chatRequests();
      assert(chats.length === 1, `expected 1 generation, got ${chats.length}`);
      const messages = chats[0].body.messages;
      assert(messages[0].role === "system", "the generation carried no system message");
      assert(
        JSON.stringify(messages).includes("tell me what you see"),
        "the user text never reached the endpoint",
      );
      assert(chats[0].body.stream === true, "the host did not ask for a stream");

      // Q1 Context Ledger: every host persists the same content-free account
      // of the exact context that crossed the provider boundary.
      const ledger = events.find((event) => event.type === "context_accounting");
      assert(ledger !== undefined, "no context_accounting event was persisted");
      const tools = chats[0].body.tools ?? [];
      const expectedContextBytes = Buffer.byteLength(
        JSON.stringify({ messages, tools }),
        "utf8",
      );
      assert(
        ledger?.requestContextBytes === expectedContextBytes,
        `ledger/provider byte mismatch: ${ledger?.requestContextBytes} != ${expectedContextBytes}`,
      );
      assert(
        ledger?.toolCount === tools.length,
        `ledger/provider tool mismatch: ${ledger?.toolCount} != ${tools.length}`,
      );
      assert(ledger?.generation === 1, `first ledger generation is ${ledger?.generation}`);
      assert(
        !JSON.stringify(ledger).includes("tell me what you see"),
        "context ledger retained user content",
      );
      const metrics = events.find((event) => event.type === "generation_metrics");
      assert(
        metrics?.generation === ledger?.generation,
        "provider metrics and context ledger are not correlated",
      );
    },
  },

  {
    id: "consent-allow",
    title: "an approved mutation is applied and reported as verified",
    hosts: ["cli", "web", "vscode"],
    consent: "allow",
    turns: () => [
      writeFileTurn("src/note.txt", ["hello from the model"]),
      say("I created src/note.txt"),
    ],
    async drive(host) {
      await host.send("create src/note.txt with a greeting");
    },
    async expect({ events, workspace, readWorkspaceFile, assert }) {
      const finished = events.filter((event) => event.type === "tool_call_finished");
      assert(finished.length >= 1, "no tool call was recorded as finished");
      const patch = finished.find(
        (event) => event.outcome.changedPaths?.length || event.outcome.status === "succeeded",
      );
      assert(
        patch?.outcome.status === "succeeded",
        `write_file did not succeed: ${JSON.stringify(patch?.outcome.status)}`,
      );
      assert(
        patch.outcome.verification !== undefined,
        "a mutation was reported without any host verification",
      );
      const content = await readWorkspaceFile(workspace, "src/note.txt");
      assert(
        content?.includes("hello from the model"),
        `the approved patch did not reach the workspace: ${JSON.stringify(content)}`,
      );
    },
  },

  {
    id: "consent-deny",
    title: "a refused mutation leaves the workspace untouched",
    hosts: ["cli", "web", "vscode"],
    consent: "deny",
    turns: () => [
      writeFileTurn("src/note.txt", ["hello from the model"]),
      say("I could not create the file"),
    ],
    async drive(host) {
      await host.send("create src/note.txt with a greeting");
    },
    async expect({ events, workspace, readWorkspaceFile, assert }) {
      const content = await readWorkspaceFile(workspace, "src/note.txt");
      assert(
        content === undefined,
        `a refused mutation was left on disk: ${JSON.stringify(content)}`,
      );
      const succeeded = events.filter(
        (event) =>
          event.type === "tool_call_finished" &&
          event.outcome.status === "succeeded" &&
          (event.outcome.changedPaths ?? []).length > 0,
      );
      assert(
        succeeded.length === 0,
        "the transcript reports a successful mutation the user refused",
      );
      // Whichever consent style the host uses, the refusal is on the record.
      const refusal = events.some(
        (event) =>
          (event.type === "tool_call_policy" && event.decision.ruling === "denied") ||
          (event.type === "tool_call_finished" && event.outcome.status === "cancelled"),
      );
      assert(refusal, "no denial or cancellation was recorded for the refused call");
    },
  },

  {
    id: "provider-error",
    title: "an endpoint failure ends the turn as a provider error",
    hosts: ["cli", "web", "vscode"],
    repeatLast: true,
    turns: () => [providerFailure(500, "context shift is not supported")],
    async drive(host) {
      await host.send("fai qualcosa");
    },
    expect({ events, assert }) {
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(
        stop?.reason === "provider_error",
        `expected provider_error, got ${stop?.reason}`,
      );
      const answers = events.filter((event) => event.type === "assistant_text");
      assert(
        answers.length === 0,
        "the host invented an assistant answer for a failed generation",
      );
    },
  },

  {
    id: "stop",
    title: "Stop cancels the turn and the generation on the wire",
    hosts: ["web", "vscode"],
    excluded: {
      cli: "Stop is Ctrl+C: a terminal signal a pipe cannot deliver, and Windows has no portable way to send it to a child process",
    },
    repeatLast: true,
    turns: () => [neverEnds("still thinking")],
    async drive(host, { provider, waitFor }) {
      await host.sendNoWait("write something very long");
      await waitFor(
        "the generation to be in flight",
        () => provider.chatRequests().length > 0,
      );
      await host.stop();
      await host.waitIdle();
      // The turn closes as soon as the host abandons the stream; the socket
      // teardown reaches the endpoint a moment later. Give it that moment —
      // the postcondition below still decides whether it ever arrived.
      await waitFor(
        "the endpoint to observe the abort",
        () => provider.chatRequests().at(-1)?.aborted === true,
        5_000,
      ).catch(() => undefined);
    },
    expect({ events, provider, assert }) {
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(stop?.reason === "cancelled", `expected cancelled, got ${stop?.reason}`);
      const request = provider.chatRequests().at(-1);
      assert(
        request?.aborted === true,
        "the endpoint never saw the request abort: Stop only changed the UI",
      );
    },
  },

  {
    id: "profile-switch",
    title: "switching profile moves the next generation to the other endpoint, conversation included",
    hosts: ["cli", "web", "vscode"],
    providers: 2,
    turns: () => [say("answer from profile alpha")],
    secondTurns: () => [say("answer from profile beta")],
    async drive(host) {
      await host.send("primo messaggio");
      await host.switchProfile("beta");
      await host.send("secondo messaggio");
    },
    expect({ allEvents, provider, secondProvider, assert }) {
      assert(
        provider.chatRequests().length === 1,
        `alpha answered ${provider.chatRequests().length} generations, expected 1`,
      );
      // A single turn on beta: the switch NO LONGER sends anything by itself.
      // It used to make two, because the host bundle went out as a first turn.
      assert(
        secondProvider.chatRequests().length === 1,
        `beta answered ${secondProvider.chatRequests().length} generations, expected 1`,
      );
      const betaRequests = secondProvider.chatRequests().map((request) =>
        JSON.stringify(request.body.messages),
      );
      assert(
        secondProvider.chatRequests()[0].body.model === "beta-model",
        "the generation after the switch did not carry the second profile's model id",
      );
      assert(
        betaRequests[0].includes("secondo messaggio"),
        "the second user message did not reach the beta profile",
      );
      // THE POINT OF THE 17 AUGUST CHANGE: the conversation follows the
      // switch. This used to assert the OPPOSITE — that the source model's
      // output must not appear — because the destination model received only a
      // bundle of pointers. Changing model mid-work means continuing THIS work
      // elsewhere.
      assert(
        betaRequests[0].includes("primo messaggio"),
        "the conversation did not follow the switch: the earlier user message is missing",
      );
      assert(
        betaRequests[0].includes("answer from profile alpha"),
        "the conversation did not follow the switch: the earlier answer is missing",
      );
      const profiles = allEvents
        .filter((event) => event.type === "chat_profile")
        .map((event) => event.profile);
      assert(
        profiles.includes("alpha") && profiles.includes("beta"),
        `the transcript does not record both profiles: ${JSON.stringify(profiles)}`,
      );
    },
  },

  {
    id: "startup-recovery",
    title: "a workspace left half-published by a killed process is recovered before the first turn",
    hosts: ["cli", "web", "vscode"],
    crashBeforeStart: true,
    turns: () => [say("I checked the workspace status")],
    async drive(host) {
      await host.send("how is the workspace?");
    },
    async expect({ workspace, readWorkspaceFile, journalsLeft, assert }) {
      const pending = await journalsLeft(workspace);
      assert(
        pending.length === 0,
        `the host served a turn with ${pending.length} pending journal(s): ${pending.join(", ")}`,
      );
      const kept = await readWorkspaceFile(workspace, "kept.txt");
      const added = await readWorkspaceFile(workspace, "added.txt");
      // Either the publication was completed or it was rolled back; what must
      // never survive is a half-applied workspace with the journal still there.
      const consistent =
        (kept === "new kept\n" && added === "brand new\n") ||
        (kept === "old kept\n" && added === undefined);
      assert(
        consistent,
        `the workspace is half-published: kept=${JSON.stringify(kept)} added=${JSON.stringify(added)}`,
      );
    },
  },

  {
    id: "warning-unresolved",
    title: "a blocking warning the model does not fix keeps the turn from completing",
    hosts: ["cli", "web", "vscode"],
    files: ROUTED_WORKSPACE,
    fileWritesPolicy: "allow",
    repeatLast: true,
    turns: () => [
      editLine("src/app/routes.ts", "  { path: 'piani', component: PianiComponent },", "  { path: 'plans', component: PianiComponent },"),
      say("I renamed the route as asked: that is intended, I am leaving the rest as it is"),
    ],
    async drive(host) {
      await host.send("rename the 'piani' route to 'plans' inside src/app/routes.ts");
    },
    expect({ events, provider, assert }) {
      const opened = events.filter((event) => event.type === "warning_opened");
      assert(opened.length > 0, "the detector never opened a warning");
      const dangling = opened.find((event) => event.warning.kind === "dangling_routes");
      assert(dangling !== undefined, `wrong warning kind: ${JSON.stringify(opened.map((e) => e.warning.kind))}`);
      assert(
        dangling.warning.severity === "blocking",
        "dangling_routes was not raised as blocking",
      );
      assert(
        !events.some((event) => event.type === "warning_resolved"),
        "a warning nobody fixed was recorded as resolved",
      );
      assert(
        !events.some((event) => event.type === "warning_acknowledged"),
        "a warning nobody accepted was recorded as acknowledged",
      );
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(
        stop?.reason === "unresolved_warnings",
        `expected unresolved_warnings, got ${stop?.reason}`,
      );
      // The model was actually asked to fix it: the host continuation reached
      // the endpoint, so this is not a warning printed and forgotten.
      const asked = provider
        .chatRequests()
        .some((request) => JSON.stringify(request.body.messages).includes("host-turn-continuation"));
      assert(asked, "the host never asked the model to resolve the warning");
    },
  },

  {
    id: "warning-resolved",
    title: "only the detector closes what the detector opened",
    hosts: ["cli", "web", "vscode"],
    files: ROUTED_WORKSPACE,
    fileWritesPolicy: "allow",
    repeatLast: true,
    turns: () => [
      editLine("src/app/routes.ts", "  { path: 'piani', component: PianiComponent },", "  { path: 'plans', component: PianiComponent },"),
      // Claiming it is fixed closes nothing; the second patch is what does.
      editLine("src/app/menu.ts", "  router.navigate(['piani']);", "  router.navigate(['plans']);"),
      say("I updated the menu too"),
    ],
    async drive(host) {
      await host.send("rename the 'piani' route to 'plans' and update its callers");
    },
    expect({ events, assert }) {
      const opened = events.filter(
        (event) => event.type === "warning_opened" && event.warning.kind === "dangling_routes",
      );
      assert(opened.length === 1, `expected one dangling_routes warning, got ${opened.length}`);
      const resolved = events.filter((event) => event.type === "warning_resolved");
      assert(
        resolved.some((event) => event.warningId === opened[0].warning.id),
        "the second patch fixed the workspace but the warning was never withdrawn",
      );
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(stop?.reason === "completed", `expected completed, got ${stop?.reason}`);
    },
  },

  {
    id: "stagnation-safe-stop",
    title: "stagnation waits for verified cleanup before stopping",
    hosts: ["cli", "web", "vscode"],
    terminalPolicy: "allow",
    agent: {
      stopAfterRepeatedFailure: 12,
      stagnation: { maxFailedCallsSinceMutation: 5 },
    },
    turns: () => {
      const fail = (label) =>
        callTool("run_command", {
          command: `node -e "process.stderr.write('${label}');process.exit(1)"`,
        });
      return [
        fail("before-1"),
        fail("before-2"),
        fail("before-3"),
        fail("before-4"),
        callTool("run_command", {
          command:
            "node -e \"require('node:fs').writeFileSync('generated.js','orphan');process.exit(1)\"",
        }),
        callTool("run_command", {
          command: "node -e \"require('node:fs').unlinkSync('generated.js')\"",
        }),
        fail("after-1"),
        fail("after-2"),
        fail("after-3"),
        fail("after-4"),
        fail("after-5"),
      ];
    },
    async drive(host) {
      await host.send("reproduce and clean up the failure, then continue the checks");
    },
    async expect({ events, provider, workspace, readWorkspaceFile, assert }) {
      const finished = events.filter((event) => event.type === "tool_call_finished");
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(
        stop?.reason === "budget_stagnation",
        `expected budget_stagnation, got ${stop?.reason}`,
      );
      assert(
        String(stop?.detail).includes("maxFailedCallsSinceMutation=5"),
        `the stop did not identify the armed ceiling: ${stop?.detail}`,
      );
      assert(
        finished.filter((event) => event.outcome.status === "failed").length === 10,
        `expected all 10 failures around cleanup, got ${finished.length} finished calls`,
      );
      assert(
        finished.some(
          (event) =>
            event.outcome.status === "succeeded" &&
            event.outcome.changedPaths?.some(
              (entry) => entry.path === "generated.js" && entry.operation === "delete",
            ),
        ),
        "the verified cleanup never completed before the stagnation stop",
      );
      assert(
        (await readWorkspaceFile(workspace, "generated.js")) === undefined,
        "the stagnation stop stranded generated.js from the failed command",
      );
      assert(
        provider.chatRequests().length === 11,
        `expected cleanup plus five post-cleanup failures, got ${provider.chatRequests().length} generations`,
      );
    },
  },

  {
    id: "support-report",
    title: "the same failure gets the same cause code on every host",
    hosts: ["cli", "web", "vscode"],
    repeatLast: true,
    // The endpoint answers the model catalog, then rejects the generation:
    // reachable, but not authorized. Two facts, one shared conclusion.
    turns: () => [providerFailure(401, "invalid api key")],
    async drive(host, { environment }) {
      await host.send("fai qualcosa");
      // The report is read through each host's own control; the scenario keeps
      // it on the environment, which is the only thing both halves share.
      environment.supportReport = await host.diagnostics();
    },
    expect({ host, environment, events, assert }) {
      const stop = events.findLast((event) => event.type === "turn_stopped");
      assert(
        stop?.reason === "provider_error",
        `expected provider_error, got ${stop?.reason}`,
      );
      const report = environment.supportReport;
      assert(report !== undefined, "the host produced no support report");
      // The cause is a shared code, not a sentence: the three surfaces render
      // the report differently and must still call this bug the same thing.
      assert(
        report.cause === "PROVIDER_AUTH_REJECTED",
        `${host.name} called a 401 "${report.cause}"`,
      );
      assert(
        report.errorCodes.includes("provider_http_401"),
        `${host.name} lost the transport status: ${JSON.stringify(report.errorCodes)}`,
      );
      // Every host runs with the sentinel credential in its environment.
      assert(
        !report.text.includes(SENTINEL_SECRET),
        `${host.name} printed the API key into the support report`,
      );
      assert(
        report.text.includes("Redacted before saving"),
        "the report does not declare what it withheld",
      );
    },
  },
  {
    id: "reasoning-record",
    title: "a profile with transcripts.reasoning records each generation's reasoning, masked, without changing the requests",
    hosts: ["cli", "web", "vscode"],
    transcripts: { reasoning: true },
    turns: () => [
      callTool("read_file", { path: "notes.txt" }, {
        reasoning: `Read notes.txt first. password: hunter2hunter2 and the key ${SENTINEL_SECRET}`,
      }),
      say("notes.txt says hello", { reasoning: "The file says hello, I can answer." }),
    ],
    files: { "notes.txt": "hello\n" },
    async drive(host) {
      await host.send("what does notes.txt say?");
    },
    expect({ events, provider, assert }) {
      const records = events.filter((event) => event.type === "assistant_reasoning");
      assert(records.length === 2, `expected 2 reasoning records, got ${records.length}`);
      const [first, second] = records;
      assert(first?.generation === 1 && second?.generation === 2, "reasoning records are not linked to their generations");
      assert(first?.text.startsWith("Read notes.txt first."), `first record lost its text: ${JSON.stringify(first?.text)}`);
      assert(!first?.text.includes("hunter2hunter2"), "a password reached the transcript in clear");
      assert(!first?.text.includes(SENTINEL_SECRET), "the API key reached the transcript in clear");
      assert(first?.redactions === 2, `expected 2 redactions, got ${first?.redactions}`);
      assert(second?.text === "The file says hello, I can answer.", "the second record was altered");
      const ledgers = events.filter((event) => event.type === "context_accounting");
      assert(
        ledgers.map((event) => event.generation).join() === "1,2",
        "the records do not share the context ledger's generation numbers",
      );

      // Recording changes nothing the endpoint receives. The second request
      // still carries the first answer's reasoning exactly as the provider
      // streamed it — today's behaviour, which the chat template decides on.
      const chats = provider.chatRequests();
      assert(chats.length === 2, `expected 2 generations, got ${chats.length}`);
      const echoed = chats[1].body.messages.find((message) => message.role === "assistant");
      assert(
        echoed?.reasoning_content === `Read notes.txt first. password: hunter2hunter2 and the key ${SENTINEL_SECRET}`,
        "the provider-bound history was changed by the reasoning record",
      );
      assert(
        !JSON.stringify(chats[1].body.messages).includes("<redacted>"),
        "the masked record leaked back into the provider-bound history",
      );
    },
  },
  {
    id: "consult-private-refused",
    title: "the private consultant shows its preview on every surface, and a refused preview sends nothing",
    hosts: ["cli", "web", "vscode"],
    consent: "deny",
    // The first gate (delegationPolicy) admits the call, so the preview is
    // the gate under test. Nothing can leave even if it were approved: the
    // key is no key and the base URL is a closed local port.
    toolsYaml: ["delegationPolicy: allow", "webPolicy: deny"],
    profileYaml: [
      "privacy:",
      "  dataClass: client",
      "  blockedTerms: [Zorvex]",
      "consult:",
      "  mode: abstract",
      "  apiKeyEnv: LH_CONTRACT_CONSULT_KEY",
      "  retention: contract test",
      "  baseUrl: https://127.0.0.1:9",
    ],
    turns: () => [
      callTool("consult_expert", {
        problem: "A nightly batch pays twice when the broker redelivers a message.",
        question: "Where should idempotency be enforced?",
      }),
      say("I continue without the consultant"),
    ],
    async drive(host) {
      await host.send("ask the expert how to make the payouts idempotent");
    },
    async expect({ events, provider, environment, assert }) {
      const proposed = events.find(
        (event) => event.type === "tool_call_proposed" && event.request?.name === "consult_expert",
      );
      assert(proposed !== undefined, "the model's consult_expert call was not recorded: the tool was not offered");
      const finished = events.find(
        (event) => event.type === "tool_call_finished" && event.callId === proposed?.request.callId,
      );
      assert(finished !== undefined, "the consult_expert call was not recorded as finished");
      assert(finished?.outcome.status !== "succeeded", "a refused consultation was reported as succeeded");
      assert(
        JSON.stringify(finished?.outcome ?? {}).includes("CONSULT_DECLINED"),
        `the refusal was not the preview's: ${JSON.stringify(finished?.outcome)}`,
      );
      // The model was told that nothing was sent.
      const chats = provider.chatRequests();
      assert(
        JSON.stringify(chats.at(-1)?.body.messages ?? []).includes("nothing was sent"),
        "the model was not told that nothing left the machine",
      );
      // The audit records the refused preview, before and instead of any request.
      const { readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const audit = await readFile(join(environment.home, ".localharness", "audit", "consult.jsonl"), "utf8").catch(() => "");
      const records = audit.trim() === "" ? [] : audit.trim().split("\n").map((line) => JSON.parse(line));
      assert(records.length === 1, `expected 1 audit record, got ${records.length}`);
      assert(records[0]?.approved === false && records[0]?.sent === false, `the audit does not say "not sent": ${audit}`);
      assert(typeof records[0]?.sha256 === "string" && records[0].sha256.length === 64, "the audit has no SHA-256");
      assert(records[0]?.dataClass === "client", "the audit lost the data class");
    },
  },
];
