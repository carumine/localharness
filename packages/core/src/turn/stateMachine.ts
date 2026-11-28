export type TurnPhase =
  | "idle"
  | "generating"
  | "evaluating"
  | "executing"
  | "stopped";

export type TurnPhaseEvent =
  | "human_input"
  | "provider_message"
  | "tool_batch"
  | "recovery"
  | "next_generation"
  | "stop";

export interface TurnPhaseTransition {
  from: TurnPhase;
  event: TurnPhaseEvent;
  to: TurnPhase;
  meaning: string;
}

/**
 * Executable transition table for the coarse turn lifecycle. Detailed budget,
 * warning and recovery decisions stay in the orchestrator; this table asserts
 * that those branches move through the same host-owned phases.
 */
export const TURN_PHASE_TRANSITIONS: readonly TurnPhaseTransition[] = [
  { from: "idle", event: "human_input", to: "generating", meaning: "Begin one externally initiated turn." },
  { from: "generating", event: "provider_message", to: "evaluating", meaning: "Adopt one complete provider response as history." },
  { from: "generating", event: "recovery", to: "generating", meaning: "Retry an aborted or malformed generation with host evidence." },
  { from: "evaluating", event: "recovery", to: "generating", meaning: "Request another generation after an evaluation guard." },
  { from: "evaluating", event: "tool_batch", to: "executing", meaning: "Admit and execute the bounded tool-call batch." },
  { from: "executing", event: "recovery", to: "generating", meaning: "Retry after a recoverable tool-loop condition." },
  { from: "executing", event: "next_generation", to: "generating", meaning: "Return verified tool outcomes to the provider." },
  { from: "generating", event: "stop", to: "stopped", meaning: "Stop before a provider message is accepted." },
  { from: "evaluating", event: "stop", to: "stopped", meaning: "Stop after evaluating a provider message." },
  { from: "executing", event: "stop", to: "stopped", meaning: "Stop during or after the tool batch." },
] as const;

export class TurnPhaseMachine {
  private current: TurnPhase = "idle";

  get phase(): TurnPhase {
    return this.current;
  }

  move(event: TurnPhaseEvent): TurnPhase {
    const transition = TURN_PHASE_TRANSITIONS.find(
      (candidate) => candidate.from === this.current && candidate.event === event,
    );
    if (!transition) {
      throw new Error(`invalid turn transition: ${this.current} --${event}--> ?`);
    }
    this.current = transition.to;
    return this.current;
  }
}
