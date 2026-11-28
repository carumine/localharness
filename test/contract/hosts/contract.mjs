/**
 * The shared handle every host adapter returns.
 *
 * A scenario talks to this object and to nothing host-specific: it sends a
 * message, answers consent, presses Stop, switches profile — and then reads
 * the transcript. Where the hosts genuinely differ (consent before execution in
 * CLI and Web, consent against the produced diff in VS Code) the difference is
 * declared as a property here, never as a second copy of the expectations.
 */

import { listTranscripts, readTranscript, waitFor } from "../harness/environment.mjs";

/**
 * @param {object} adapter
 * @param {string} adapter.name
 * @param {import("../harness/environment.mjs").ScenarioEnvironment} adapter.environment
 * @param {(text: string) => Promise<void>} adapter.submit
 * @param {() => boolean|Promise<boolean>} adapter.isIdle
 * @param {(decision: "allow"|"deny") => void} adapter.setConsent
 * @param {() => Promise<void>} adapter.close
 * @param {() => Promise<void>} [adapter.stop]
 * @param {(name: string) => Promise<void>} [adapter.switchProfile]
 * @param {() => Promise<{cause: string, errorCodes: string[], text: string}>} [adapter.diagnostics]
 * @param {unknown[]} [adapter.uiEvents]
 */
export function createHostContract(adapter) {
  const { environment } = adapter;

  const waitIdle = (timeoutMs = 30_000) =>
    waitFor(`${adapter.name} to finish the turn`, () => adapter.isIdle(), timeoutMs);

  return {
    name: adapter.name,
    uiEvents: adapter.uiEvents ?? [],

    /** Send and wait for the turn to close. */
    async send(text, timeoutMs) {
      await adapter.submit(text);
      await waitIdle(timeoutMs);
    },

    /** Send and return immediately: for Stop and cancellation scenarios. */
    async sendNoWait(text) {
      await adapter.submit(text);
    },

    waitIdle,

    setConsent(decision) {
      adapter.setConsent(decision);
    },

    async stop() {
      if (!adapter.stop) throw new Error(`${adapter.name} has no Stop control`);
      await adapter.stop();
    },

    async switchProfile(name) {
      if (!adapter.switchProfile) {
        throw new Error(`${adapter.name} cannot switch profile`);
      }
      await adapter.switchProfile(name);
    },


    /**
     * The support report this host would hand a user, as they would obtain it:
     * a slash command, an HTTP route, an editor command. The scenario compares
     * the cause codes, never the presentation.
     */
    async diagnostics() {
      if (!adapter.diagnostics) {
        throw new Error(`${adapter.name} has no support report control`);
      }
      return adapter.diagnostics();
    },

    /** Every persisted chat of this scenario, oldest first. */
    async transcripts() {
      const paths = await listTranscripts(environment.transcriptsDir);
      const chats = [];
      for (const path of paths) {
        chats.push({ path, events: await readTranscript(path) });
      }
      return chats;
    },

    /** The events of the most recent chat: what one turn produced. */
    async events() {
      const chats = await this.transcripts();
      if (chats.length === 0) {
        throw new Error(`${adapter.name} persisted no transcript at all`);
      }
      return chats.at(-1).events;
    },

    close: () => adapter.close(),
  };
}
