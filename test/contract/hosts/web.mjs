/**
 * The Web host driven at its public session boundary. HTTP authentication and
 * origin checks have their own focused tests; this adapter exercises the real
 * browser host composition, decisions, Stop, profile switching, persistence,
 * tools, and provider sockets without substituting its orchestrator.
 */

import { WebSession } from "../../../apps/web/dist/index.js";
import { createHostContract } from "./contract.mjs";

export const WEB = {
  name: "web",
  consentStyle: "pre-execution",
  supports: new Set([
    "send",
    "stop",
    "consent",
    "profile",
    "recovery",
    "startupRecovery",
    "diagnostics",
  ]),

  async start(environment, options = {}) {
    const previous = swapEnv(environment.env, options.profile);
    const posted = [];
    let consentDecision = "allow";
    let session;

    try {
      session = await WebSession.create(
        {
          workspaceRoot: environment.workspace,
          ...(options.profile ? { profile: options.profile } : {}),
          env: process.env,
        },
        (message) => {
          posted.push(message);
          if (message?.type !== "decision_requested") return;
          queueMicrotask(() => {
            if (message.decision.kind === "warning") {
              session?.decide(message.decision.id, "deny");
              return;
            }
            session?.decide(
              message.decision.id,
              consentDecision === "allow" ? "allow_once" : "deny",
            );
          });
        },
      );
      session.start();
    } catch (error) {
      restoreEnv(previous);
      throw error;
    }

    return createHostContract({
      name: "web",
      environment,
      uiEvents: posted,
      setConsent(decision) {
        consentDecision = decision;
      },
      async submit(text) {
        if (!session.submit(text)) throw new Error("Web session refused the message");
      },
      isIdle: () => !session.busy,
      async stop() {
        session.cancel();
      },
      switchProfile: (name) => session.switchProfile(name),
      diagnostics: () => session.diagnostics(),
      async close() {
        await session.dispose();
        WEB.lastPosted = posted;
        restoreEnv(previous);
      },
    });
  },
};

function swapEnv(env, profile) {
  const keys = [
    "HOME",
    "USERPROFILE",
    "LOCALHARNESS_CONFIG",
    "LOCALHARNESS_WORKSPACE",
    "LOCALHARNESS_PROFILE",
    "LOCALHARNESS_API_KEY",
    // The private consultant's key variable (consult-private-refused).
    "LH_CONTRACT_CONSULT_KEY",
  ];
  const previous = {};
  for (const key of keys) {
    previous[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  if (profile !== undefined) process.env.LOCALHARNESS_PROFILE = profile;
  return previous;
}

function restoreEnv(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
