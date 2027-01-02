/**
 * What the page knows about the session and the turn, shared by its modules.
 *
 * All of it is derived from host events and is safe to lose: a reconnect
 * re-reads the bootstrap snapshot rather than repairing this in place, which
 * is why nothing here needs to be persisted or reconciled. Each field keeps
 * the one module that writes it named in its comment; the others only read.
 */

export type AnyRecord = Record<string, any>;

/** The host's view of the session, as the last snapshot reported it (topbar.ts). */
export const session = {
  busy: false,
  // Whether a host snapshot has ever reported the busy state. The first one is
  // a transition too — it is what puts the caret in the composer on load.
  busyKnown: false,
  /** Whether this host accepts messages into its session queue during a turn. */
  queuesMessages: false,
  /** The host's queue length; zero when the capability is not reported. */
  queued: 0,
  supportsImages: false,
  lastState: {} as AnyRecord,
  /**
   * The recording ceiling the host reports, and the whole permission to record.
   *
   * `undefined` means the active profile declares no transcription service, and
   * the control is not in the page at all. The number itself comes from the
   * profile rather than from a constant here, so the cap is something the
   * person who configured the service chose.
   */
  transcriptionMaxSeconds: undefined as number | undefined,
  /** Whether the host last found the transcription service answering. */
  transcriptionAvailable: undefined as boolean | undefined,
  /**
   * The autoplay rule the host reports for the profile's speech service.
   *
   * `undefined` means the profile declares no speech service. Nothing about
   * WHERE that voice comes from reaches the page — it posts to this host and
   * the host posts onward, which is what keeps `connect-src 'self'` true and
   * needs no `media-src` in the CSP, because Web Audio plays decoded samples
   * rather than loading a media element. Without a service the page can still
   * read answers with a voice installed on the device (see
   * `activeVoiceEngine`), which sends the text nowhere.
   */
  speechAutoplay: undefined as "voice" | "always" | "never" | undefined,
  /**
   * Whether the active profile declares an image service, and the whole
   * permission to draw: false, and the image control is not in the page at all.
   * As with the voice, nothing about where that service lives reaches the page.
   */
  imageService: false,
  /** Whether the host last found the image service answering. */
  imageServiceAvailable: undefined as boolean | undefined,
  /**
   * Whether the image service and the chat model take turns at one address.
   * When they do, the mode follows whichever of the two is running instead of
   * being chosen (imageMode.ts).
   */
  imageServiceShared: false,
  sessionMode: "chat" as "chat" | "workspace",
  // The transcript the host is appending to. Selecting history changes this id
  // only after the host has reopened the transcript as a live conversation
  // (topbar.ts from snapshots, sidebar.ts from the chat list).
  currentChatId: "",
  recoveryNoted: false,
};

/** The turn in flight and the composer's provenance, as the voice needs them. */
export const conversation = {
  /**
   * Whether the composer currently holds words that arrived from a
   * transcription (composer.ts).
   *
   * This is the whole answer to "was that message dictated?", and it is a page
   * fact rather than a host one. A voice note is not a message here: it is text
   * in the composer, editable before anything is sent, so by the time the host
   * sees a message it cannot tell — and does not need to tell — that it began
   * as audio. Keeping the decision in the page means `submit()`, the transcript
   * and the `/api/messages` protocol are all unchanged, and the one surface that
   * has a microphone and speakers is the one that decides what to do with them.
   *
   * It stays true through edits, deliberately: correcting a proper noun whisper
   * got wrong is still having dictated the message. It goes false when the
   * composer is emptied, because at that point whatever is typed next is a
   * message someone chose to write.
   */
  composerFromVoice: false,
  /**
   * Whether the composer is addressed to the image service (imageMode.ts).
   *
   * A page fact, like `composerFromVoice`, and for the same reason: the host
   * has two routes and does not guess between them. A photograph with "what is
   * this?" and a photograph with "make it night" look the same until someone
   * says which service they are talking to, so the choice is a control someone
   * pressed rather than something inferred from the words.
   */
  imageMode: false,
  /**
   * `composerFromVoice` as it was when the running turn was submitted.
   *
   * Copied rather than read, because the composer is cleared optimistically the
   * moment a message is sent: by the time the answer arrives, the box is empty
   * and the flag with it. This is the value for the turn in flight, and it is
   * restored if the host refuses the message, exactly as the text is.
   */
  replyAloud: false,
  /** The final assistant text of the running turn, and the only thing read aloud. */
  lastAssistantText: "",
  /**
   * Whether this page asked the running turn to stop.
   *
   * `turn_done` is published from a `finally`, so it arrives after a
   * cancellation too and carries nothing that says so. The page is the only
   * party that knows it pressed Stop, and an answer nobody waited for is not
   * one to read aloud.
   */
  turnStopped: false,
};
