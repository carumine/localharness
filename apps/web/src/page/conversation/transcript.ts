/**
 * The conversation log: turns, messages, reasoning, measurements, and the
 * transcript events that draw them.
 *
 * The page groups what a turn produces — reasoning, tool cards, the answer,
 * its measurements — under one assistant turn, the way the transcript records
 * it. Everything drawn here comes from a host event; nothing is inferred from
 * the UI, and model text reaches the DOM only through the Markdown renderer,
 * which builds elements one by one from parsed text.
 */
import { icon, renderMarkdown } from "@localharness/markdown";
import { lightbox, lightboxImage, log, prompt, welcome } from "../core/dom.js";
import { brandSvg, ICON } from "../core/icons.js";
import { numberFormat, t } from "../core/preferences.js";
import { type AnyRecord, conversation, session } from "../core/state.js";
import { actionButton, copyText, flashDone, markdownHooks } from "../core/ui.js";
import { attachPicture } from "../composer/attachments.js";
import { refreshSend } from "../composer/composer.js";
import { setImageMode } from "../composer/imageMode.js";
import { resetArtifacts, trackArtifactEvent } from "./artifacts.js";
import { resetContext, updateContext } from "./contextMeter.js";
import { follow } from "./scroll.js";
import { createSpeakButton } from "./speaker.js";
import {
  finishTool,
  markToolPolicy,
  markToolStarted,
  proposedTool,
  renderPlan,
  renderToolDiagnostics,
  resetToolCards,
} from "./toolCards.js";

/** The assistant turn being written to: one avatar, everything the turn produced. */
export interface AssistantTurn {
  turn: HTMLElement;
  body: HTMLElement;
  actions: HTMLElement;
  speak: HTMLButtonElement;
}

let assistantTurn: AssistantTurn | undefined;
// The segment currently streaming, kept so a delta can extend it in place
// instead of appending a new block per token.
let assistantLive: { segment: HTMLElement; text: string } | undefined;
let reasoningLive:
  | { details: HTMLDetailsElement; label: HTMLElement; body: HTMLElement; text: string; startedAt: number; timer: number }
  | undefined;
/**
 * Whether this generation's reasoning already streamed into a live block. The
 * recorded `assistant_reasoning` that follows it is then the same text, and
 * drawing it again would show every thought twice.
 */
let reasoningStreamed = false;
let liveMetrics: HTMLElement | undefined;
let typingIndicator: HTMLElement | undefined;
let renderScheduled = false;
let latestTurn: HTMLElement | undefined;
/** The final answer text of each assistant turn, for its copy and 🔊 controls. */
const messageText = new Map<HTMLElement, string>();
/** Requests to the image service whose result has not been drawn yet, by request id. */
const pendingPictures = new Map<string, { node: HTMLElement; timer: number | undefined }>();
/** Object URLs minted for the pictures in the log. A redraw is what lets go of them. */
const pictureUrls: string[] = [];

/** The answer a turn gave, as its copy and 🔊 controls read it. */
export function answerText(turn: HTMLElement): string | undefined {
  return messageText.get(turn);
}

export function removeWelcome(): void {
  // Hidden rather than removed: the suggestion buttons are read once at load,
  // and an element taken out of the DOM would take their listeners with it.
  welcome.hidden = true;
}

/**
 * Show the welcome panel exactly when the conversation is empty.
 *
 * Derived from what was actually drawn rather than from the event list, because
 * "empty" is a property of the log: the panel is its only permanent child, so
 * anything beside it is conversation. Called after every redraw — a new chat
 * and a resumed one both come back through here, which is what stopped a fresh
 * chat from opening onto a blank column that only a reload could fix.
 */
export function syncWelcome(): void {
  welcome.hidden = log.childElementCount > 1;
}

function markLatest(turn: HTMLElement): void {
  latestTurn?.classList.remove("latest");
  latestTurn = turn;
  turn.classList.add("latest");
}

/**
 * The assistant turn that events are currently being written into.
 *
 * Everything a turn produces between two user messages — reasoning, tool cards,
 * approvals, the answer and its metrics — lands in one turn under one avatar,
 * in the order the host reported it. The actions row stays last: content is
 * inserted before it.
 */
export function openAssistantTurn(): AssistantTurn {
  if (assistantTurn?.turn.isConnected) return assistantTurn;
  removeWelcome();
  const turn = document.createElement("article");
  turn.className = "turn assistant";
  turn.dataset.messageRole = "assistant";
  turn.dataset.aiGenerated = "true";
  turn.setAttribute("aria-label", t("aiMessage"));
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.appendChild(brandSvg());
  const body = document.createElement("div");
  body.className = "turn-body";
  const meta = document.createElement("div");
  meta.className = "turn-meta";
  const badge = document.createElement("span");
  badge.className = "ai-badge";
  badge.textContent = t("aiLabel");
  meta.append(document.createTextNode("LocalHarness"), badge);
  const actions = document.createElement("div");
  actions.className = "message-actions";
  actions.hidden = true;
  const copy = actionButton(ICON.copy, t("copy"), (button) => {
    const text = messageText.get(turn);
    if (!text) return;
    void copyText(text).then((ok) => {
      if (ok) flashDone(button, ICON.copy);
    });
  });
  const speak = createSpeakButton(turn);
  actions.append(copy, speak);
  body.append(meta, actions);
  turn.append(avatar, body);
  log.appendChild(turn);
  markLatest(turn);
  assistantTurn = { turn, body, actions, speak };
  follow();
  return assistantTurn;
}

export function appendToTurn(node: Node): void {
  const turn = openAssistantTurn();
  turn.body.insertBefore(node, turn.actions);
  follow();
}

/** Record the answer a turn gave, which its copy and 🔊 controls act on. */
function setTurnText(turn: AssistantTurn, text: string): void {
  messageText.set(turn.turn, text);
  // Copy and 🔊 act on a whole answer, so they appear when the turn has one:
  // hidden while it is still being written, shown again by `turn_done`.
  turn.actions.hidden = text.trim() === "" || (session.busy && turn === assistantTurn);
}

function showTyping(): void {
  if (typingIndicator?.isConnected) return;
  typingIndicator = document.createElement("div");
  typingIndicator.className = "typing";
  typingIndicator.setAttribute("aria-label", t("writing"));
  typingIndicator.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
  appendToTurn(typingIndicator);
}

export function removeTyping(): void {
  typingIndicator?.remove();
  typingIndicator = undefined;
}

/** A new block of answer text inside the current turn. */
function newAnswerSegment(): HTMLElement {
  removeTyping();
  const segment = document.createElement("div");
  segment.className = "message-content markdown";
  appendToTurn(segment);
  // The live metric row is opened by `generation_started`, before the first
  // delta has anything to attach it to. Moving it back below the text keeps it
  // under the answer it measures, which is where its styling expects it.
  if (liveMetrics?.isConnected) assistantTurn!.body.insertBefore(liveMetrics, assistantTurn!.actions);
  return segment;
}

/** The streamed answer segment is finished: the next text opens a new one. */
export function endAnswerSegment(): void {
  assistantLive = undefined;
}

/** Render streamed text at most once per frame; tokens arrive faster than that. */
function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  window.requestAnimationFrame(() => {
    renderScheduled = false;
    if (assistantLive) renderMarkdown(assistantLive.segment, assistantLive.text, markdownHooks);
    if (reasoningLive) reasoningLive.body.textContent = reasoningLive.text;
    follow();
  });
}

function renderUserMessage(text: string, images: readonly string[]): void {
  closeReasoning();
  removeTyping();
  assistantTurn = undefined;
  removeWelcome();
  const turn = document.createElement("article");
  turn.className = "turn user";
  turn.dataset.messageRole = "user";
  const body = document.createElement("div");
  body.className = "user-body";
  if (images.length > 0) {
    const gallery = document.createElement("div");
    gallery.className = "image-gallery";
    for (const source of images) {
      const open = document.createElement("button");
      open.type = "button";
      open.title = t("imagePreview");
      const image = document.createElement("img");
      image.src = source;
      image.alt = t("attachedImage");
      image.loading = "lazy";
      open.appendChild(image);
      open.addEventListener("click", () => {
        lightboxImage.src = source;
        lightbox.showModal();
      });
      gallery.appendChild(open);
    }
    body.appendChild(gallery);
  }
  if (text.trim() !== "") {
    const bubble = document.createElement("div");
    bubble.className = "message-content bubble";
    bubble.textContent = text;
    body.appendChild(bubble);
    const actions = document.createElement("div");
    actions.className = "message-actions";
    actions.append(
      actionButton(ICON.copy, t("copy"), (button) => {
        void copyText(text).then((ok) => {
          if (ok) flashDone(button, ICON.copy);
        });
      }),
      actionButton(ICON.edit, t("edit"), () => {
        prompt.value = text;
        conversation.composerFromVoice = false;
        refreshSend();
        prompt.focus();
        prompt.setSelectionRange(prompt.value.length, prompt.value.length);
      }),
    );
    body.appendChild(actions);
  }
  turn.appendChild(body);
  log.appendChild(turn);
  follow();
}

export function note(text: string, level = ""): HTMLElement {
  const node = document.createElement("div");
  node.className = `event-note${level ? ` ${level}` : ""}`;
  node.textContent = text;
  // Inside a turn when one is open, so a warning sits with the work it is
  // about; on its own otherwise.
  if (assistantTurn?.turn.isConnected) appendToTurn(node);
  else {
    log.appendChild(node);
    follow();
  }
  return node;
}

function metricPill(text: string, className = ""): HTMLElement {
  const node = document.createElement("span");
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderMetrics(row: HTMLElement, metrics: AnyRecord, active: boolean): void {
  const pills: HTMLElement[] = [];
  if (active) pills.push(metricPill(t("generating"), "active"));
  if (typeof metrics.promptTokens === "number") {
    const context = typeof metrics.contextSize === "number"
      ? `${numberFormat(metrics.promptTokens)} / ${numberFormat(metrics.contextSize)}`
      : numberFormat(metrics.promptTokens);
    pills.push(metricPill(t("contextShort", { value: context })));
  }
  if (typeof metrics.completionTokens === "number") {
    pills.push(metricPill(t("tokensOut", { count: numberFormat(metrics.completionTokens) })));
  }
  if (typeof metrics.tokensPerSecond === "number") {
    pills.push(metricPill(t("tokensPerSecond", { rate: numberFormat(metrics.tokensPerSecond, 1) })));
  }
  if (typeof metrics.elapsedMs === "number") {
    pills.push(metricPill(t("seconds", { value: numberFormat(metrics.elapsedMs / 1000, 1) })));
  }
  row.replaceChildren(...pills);
}

function beginMetrics(contextSize?: number): void {
  liveMetrics = document.createElement("div");
  liveMetrics.className = "metric-row";
  renderMetrics(liveMetrics, { contextSize }, true);
  appendToTurn(liveMetrics);
}

// ── reasoning ────────────────────────────────────────────────────────────

function openReasoning(): NonNullable<typeof reasoningLive> {
  if (reasoningLive) return reasoningLive;
  reasoningStreamed = true;
  removeTyping();
  const details = document.createElement("details");
  details.className = "thought live";
  const summary = document.createElement("summary");
  const spark = icon(ICON.spark, "icon thought-spark");
  const label = document.createElement("span");
  label.className = "thought-label";
  label.textContent = t("thinking");
  summary.append(spark, label);
  const body = document.createElement("div");
  details.append(summary, body);
  appendToTurn(details);
  const startedAt = Date.now();
  // The elapsed time is the only sign of progress a collapsed thought gives.
  const timer = window.setInterval(() => {
    label.textContent = `${t("thinking")} ${Math.round((Date.now() - startedAt) / 1000)} s`;
  }, 1000);
  reasoningLive = { details, label, body, text: "", startedAt, timer };
  return reasoningLive;
}

/** How much of a recorded reasoning is shown: its start and its end. */
const REASONING_HEAD_CHARS = 2_000;
const REASONING_TAIL_CHARS = 4_000;

/**
 * A recorded `assistant_reasoning` as a closed block, opened on a click: the
 * transcript of a reopened chat.
 * Long reasoning keeps its start and its end — where the model sets out and
 * where it decides — and says how much of the middle it leaves out. Text only:
 * model output is never parsed as markup here.
 */
export function recordedReasoningNode(event: AnyRecord): HTMLElement | undefined {
  const text = typeof event.text === "string" ? event.text : "";
  if (text.trim() === "") return undefined;
  const details = document.createElement("details");
  details.className = "thought recorded";
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "thought-label";
  label.textContent = t("reasoning");
  summary.append(icon(ICON.spark, "icon thought-spark"), label);
  const body = document.createElement("div");
  const omitted = text.length - REASONING_HEAD_CHARS - REASONING_TAIL_CHARS;
  body.textContent =
    omitted > 0
      ? `${text.slice(0, REASONING_HEAD_CHARS)}\n${t("reasoningOmitted", { count: numberFormat(omitted) })}\n${text.slice(-REASONING_TAIL_CHARS)}`
      : text;
  if (event.truncated === true) {
    body.textContent += `\n${t("reasoningCutWhenRecorded", { bytes: numberFormat(Number(event.originalBytes ?? 0)) })}`;
  }
  details.append(summary, body);
  return details;
}

/** The model stopped reasoning: freeze the thought with how long it took. */
export function closeReasoning(): void {
  if (!reasoningLive) return;
  const live = reasoningLive;
  reasoningLive = undefined;
  window.clearInterval(live.timer);
  live.details.classList.remove("live");
  live.body.textContent = live.text;
  live.label.textContent = t("thoughtFor", { seconds: Math.max(1, Math.round((Date.now() - live.startedAt) / 1000)) });
}

// ── pictures from the image service ──────────────────────────────────────

/** A line inside the turn saying why there is no picture where one was asked for. */
function pictureNote(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "event-note warning";
  node.textContent = text;
  return node;
}

/**
 * `image_request`: a place in the turn for the picture that was asked for.
 *
 * The clock runs only while the host is busy, which is to say only for a
 * request actually in flight: a request replayed from a transcript is drawn
 * with its result in the same pass, and one that has none is settled by
 * `settleAfterReplay` rather than left counting seconds that are not passing.
 */
function beginPicture(requestId: string): void {
  const node = document.createElement("div");
  node.className = "picture-pending";
  const dots = document.createElement("span");
  dots.className = "typing";
  dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
  const label = document.createElement("span");
  label.textContent = t("drawing");
  node.append(dots, label);
  appendToTurn(node);
  let timer: number | undefined;
  if (session.busy) {
    const startedAt = Date.now();
    // Half a minute is a long time to look at three dots: the seconds are the
    // only sign that the request is still being worked on.
    timer = window.setInterval(() => {
      label.textContent = t("drawingFor", { seconds: Math.round((Date.now() - startedAt) / 1000) });
    }, 1000);
  }
  pendingPictures.set(requestId, { node, timer });
}

/**
 * The picture itself, with the two things one does with it.
 *
 * It is fetched and shown through an object URL rather than pointed at the
 * artifact route. The page's CSP allows images from `data:` and `blob:` only —
 * no origin at all, this one included — and that stays true: the bytes arrive
 * through `connect-src 'self'` like every other request the page makes, and the
 * URL the image loads is one only this page's script could have minted.
 */
function pictureFigure(path: string, event: AnyRecord): HTMLElement {
  const figure = document.createElement("div");
  figure.className = "picture";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "picture-open";
  open.title = t("imagePreview");
  const image = document.createElement("img");
  image.alt = t("generatedImage");
  // The size the host read from the file reserves the space before the bytes
  // arrive, so the log does not jump when they do.
  if (typeof event.width === "number" && typeof event.height === "number") {
    image.width = event.width;
    image.height = event.height;
  }
  open.appendChild(image);

  const name = path.split("/").pop() || "image.png";
  const href = `/api/artifacts/${encodeURIComponent(path)}`;
  const actions = document.createElement("div");
  actions.className = "picture-actions";
  const download = document.createElement("a");
  download.href = href;
  download.download = name;
  download.append(icon(ICON.download), document.createTextNode(t("download", { name })));
  const again = document.createElement("button");
  again.type = "button";
  again.disabled = true;
  again.append(icon(ICON.wand), document.createTextNode(t("editAgain")));
  // Article 50 of the EU AI Act: a synthetic picture says so where people see
  // it, not only in the file's metadata (images/imageService.ts, markAiGenerated).
  const label = document.createElement("span");
  label.className = "picture-ai";
  label.title = t("aiGeneratedTitle");
  label.textContent = t("aiGenerated");
  actions.append(label, download, again);
  if (typeof event.width === "number" && typeof event.height === "number" && typeof event.elapsedMs === "number") {
    const meta = document.createElement("span");
    meta.className = "picture-meta";
    meta.textContent = t("imageMeta", {
      width: event.width,
      height: event.height,
      seconds: numberFormat(event.elapsedMs / 1000, 1),
    });
    actions.appendChild(meta);
  }
  figure.append(open, actions);

  void fetch(href)
    .then(async (response) => {
      if (!response.ok) throw new Error(String(response.status));
      const picture = new Blob([await response.arrayBuffer()], { type: "image/png" });
      const url = URL.createObjectURL(picture);
      pictureUrls.push(url);
      image.src = url;
      open.addEventListener("click", () => {
        lightboxImage.src = url;
        lightbox.showModal();
      });
      again.disabled = false;
      // The picture goes back into the composer as an attachment, with the
      // mode that sends it to the service that made it: what is typed next is
      // what to change.
      again.addEventListener("click", () => {
        setImageMode(true);
        void attachPicture(picture, name).then(() => {
          refreshSend();
          prompt.focus();
        });
      });
      follow();
    })
    .catch(() => {
      // The transcript outlives the file: a chat reopened after its pictures
      // were cleared away says so, instead of showing a broken frame.
      figure.replaceWith(pictureNote(t("imageGone")));
    });
  return figure;
}

/** `image_result`: the picture, or the reason there is none, where the dots were. */
function finishPicture(event: AnyRecord): void {
  const pending = pendingPictures.get(String(event.requestId ?? ""));
  if (pending) {
    window.clearInterval(pending.timer);
    pendingPictures.delete(String(event.requestId ?? ""));
  }
  const node =
    event.status === "succeeded" && typeof event.path === "string"
      ? pictureFigure(event.path, event)
      : pictureNote(
          event.status === "cancelled"
            ? t("imageCancelled")
            : t("imageFailed", { detail: typeof event.detail === "string" ? event.detail : "" }),
        );
  if (pending?.node.isConnected) pending.node.replaceWith(node);
  else appendToTurn(node);
  follow();
}

// ── the live turn, as host messages drive it ─────────────────────────────

/** `generation_started`: a turn to write into, a typing sign, a metric row. */
export function startGeneration(contextSize?: number): void {
  reasoningStreamed = false;
  openAssistantTurn();
  if (!assistantLive && !reasoningLive) showTyping();
  beginMetrics(contextSize);
}

export function showGenerationProgress(metrics: AnyRecord | undefined): void {
  if (liveMetrics) renderMetrics(liveMetrics, metrics ?? {}, true);
}

export function showPromptProgress(progress: AnyRecord | undefined): void {
  if (liveMetrics && progress && progress.total > 0) {
    const percent = Math.round(progress.processed / progress.total * 100);
    const first = liveMetrics.firstElementChild;
    if (first) first.textContent = t("prefill", { percent });
  }
}

export function appendAnswerDelta(text: string): void {
  closeReasoning();
  if (!assistantLive) assistantLive = { segment: newAnswerSegment(), text: "" };
  assistantLive.text += text;
  // Tracked as it streams so the answer is ready to be read the moment the
  // turn ends, and kept against the turn so its 🔊 speaks the same words the
  // screen shows rather than a stale prefix of them.
  conversation.lastAssistantText = assistantLive.text;
  setTurnText(openAssistantTurn(), assistantLive.text);
  scheduleRender();
}

export function appendReasoningDelta(text: string): void {
  const live = openReasoning();
  live.text += text;
  scheduleRender();
}

/**
 * `turn_done`: freeze whatever was still live and hand back the turn, whose
 * actions are shown again once the host reports the session idle.
 */
export function finishTurn(): AssistantTurn | undefined {
  closeReasoning();
  removeTyping();
  assistantLive = undefined;
  liveMetrics = undefined;
  return assistantTurn;
}

export function showTurnActions(turn: AssistantTurn): void {
  setTurnText(turn, messageText.get(turn.turn) ?? "");
}

/**
 * Empty the log down to the welcome panel before a redraw.
 *
 * A complete clear, so nothing the selector list forgot can survive into the
 * next chat; the composer is never touched, because it lives outside the log
 * in its own grid row.
 */
export function resetTranscript(): void {
  closeReasoning();
  reasoningStreamed = false;
  log.replaceChildren(welcome);
  resetToolCards();
  // The rows these keyed are the ones just removed from the log. A redraw is
  // the only thing that ever takes a message away, so it is the only thing
  // that has to let go of its text.
  messageText.clear();
  for (const pending of pendingPictures.values()) window.clearInterval(pending.timer);
  pendingPictures.clear();
  for (const url of pictureUrls.splice(0)) URL.revokeObjectURL(url);
  assistantLive = undefined;
  assistantTurn = undefined;
  latestTurn = undefined;
  typingIndicator = undefined;
  liveMetrics = undefined;
  resetContext();
  resetArtifacts();
}

/** Replayed text is final: nothing is streaming into it any more. */
export function settleAfterReplay(): void {
  assistantLive = undefined;
  if (!session.busy) {
    assistantTurn = undefined;
    // A request with no result and nothing running: the host stopped between
    // the two events. It is said, not left as dots that will never resolve.
    for (const pending of pendingPictures.values()) {
      window.clearInterval(pending.timer);
      pending.node.replaceWith(pictureNote(t("imageInterrupted")));
    }
    pendingPictures.clear();
  }
}

// ── transcript events ────────────────────────────────────────────────────

/**
 * The line a compaction or a handoff leaves in the conversation, with the
 * facts the editor's note gives (VS Code transcriptRenderer.ts): when it
 * happened, how full the window was, what was summarised, kept or reloaded.
 * It is what tells a reader, after a reload, where the chat went on from a
 * summary instead of from the messages above it.
 */
export function contextHandoffText(event: AnyRecord): string {
  const used = typeof event.usedTokens === "number" ? event.usedTokens : 0;
  const total = numberFormat(Number(event.contextSize ?? 0));
  const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
  let text: string;
  if (event.reason === "provider_rejected") {
    text = t("contextRejected") + (typeof event.requestTokens === "number"
      ? t("contextRatio", { used: numberFormat(event.requestTokens), total })
      : t("contextOfWindow", { total }));
  } else if (event.style === "compact") {
    text = (event.reason === "manual" ? t("contextCompactedOnRequest") : t("contextCompacted")) +
      (used > 0 ? t("contextAt", { used: numberFormat(used), total }) : "") +
      t("contextSummarized", { count: Number(event.removedMessages ?? 0) }) +
      (count(event.keptMessages) > 0 ? t("contextKept", { count: count(event.keptMessages) }) : "") +
      (count(event.restoredFiles) > 0 ? t("contextFilesReloaded", { count: count(event.restoredFiles) }) : "");
  } else {
    text = t("contextHandedOff", { used: numberFormat(used), total });
  }
  if (event.style !== "compact") text += t("contextFresh");
  if (event.noteSource === "host") text += t("contextHostFacts");
  return text;
}

export function renderTranscriptEvent(event: AnyRecord): void {
  trackArtifactEvent(event);
  switch (event.type) {
    case "user_message":
      renderUserMessage(
        typeof event.text === "string" ? event.text : "",
        Array.isArray(event.images) ? event.images.filter((image: unknown) => typeof image === "string") : [],
      );
      break;
    // Recorded with `transcripts.reasoning: true`. Live, the same text has
    // already streamed into a block; replayed, this is the only copy of it.
    case "assistant_reasoning": {
      if (reasoningStreamed) {
        reasoningStreamed = false;
        break;
      }
      const node = recordedReasoningNode(event);
      if (node) appendToTurn(node);
      break;
    }
    case "assistant_text": {
      const text = typeof event.text === "string" ? event.text : "";
      closeReasoning();
      const segment = assistantLive?.segment ?? newAnswerSegment();
      renderMarkdown(segment, text, markdownHooks);
      assistantLive = undefined;
      setTurnText(openAssistantTurn(), text);
      // The final text of the turn, and the only thing read aloud. Replacing
      // rather than appending is what makes an agentic turn speak its answer
      // instead of every intermediate thing the model said on the way to it.
      conversation.lastAssistantText = text;
      break;
    }
    // A request to the image service reads like a message and is answered like
    // one, but by the other service: the same bubble, then a place for a
    // picture instead of a place for text.
    case "image_request":
      renderUserMessage(
        typeof event.prompt === "string" ? event.prompt : "",
        Array.isArray(event.images) ? event.images.filter((image: unknown) => typeof image === "string") : [],
      );
      beginPicture(String(event.requestId ?? ""));
      break;
    case "image_result":
      finishPicture(event);
      break;
    case "tool_call_proposed":
      proposedTool(event.request);
      break;
    case "tool_call_policy":
      markToolPolicy(event);
      break;
    case "tool_call_started":
      markToolStarted(event);
      break;
    case "tool_call_finished":
      finishTool(event);
      break;
    case "generation_metrics": {
      const row = liveMetrics ?? document.createElement("div");
      row.className = "metric-row";
      if (!row.isConnected) appendToTurn(row);
      renderMetrics(row, event.metrics ?? {}, false);
      liveMetrics = undefined;
      if (typeof event.metrics?.promptTokens === "number") {
        updateContext(
          event.metrics.promptTokens + (typeof event.metrics.completionTokens === "number" ? event.metrics.completionTokens : 0),
          typeof event.metrics.contextSize === "number" ? event.metrics.contextSize : undefined,
        );
      }
      break;
    }
    // Profile provenance remains in the transcript and the active profile is
    // already visible in the chrome. Model switches should not insert status
    // prose between conversation messages.
    case "chat_profile":
      break;
    case "turn_stopped":
      if (event.reason !== "completed") note(t("turnStopped", { detail: event.detail ?? event.reason }), "warning");
      break;
    case "turn_continuation":
      note(t("hostContinued", { reason: String(event.reason).replaceAll("_", " ") }));
      break;
    case "context_handoff":
      note(contextHandoffText(event), "context-handoff");
      break;
    case "provider_retry":
      note(
        t("providerRetry", {
          code: String(event.code),
          attempt: String(event.attempt),
          max: String(event.maxAttempts),
          seconds: String(Math.round(Number(event.delayMs) / 1000)),
        }),
        "warning",
      );
      break;
    case "change_diagnostics": {
      const inDetail = renderToolDiagnostics(event);
      // Errors stay visible as host warnings even when their full finding is
      // also in the modification. Other results need no transcript note when
      // there is a card to hold them; without one, keep the old fallback.
      if (event.status === "errors" || !inDetail) {
        note(t("codeDiagnostics", { detail: event.detail }), event.status === "errors" ? "warning" : "");
      }
      break;
    }
    case "warning_opened":
      note(t("workspaceWarning", { message: event.warning?.message ?? t("workspaceWarningFallback") }), "warning");
      break;
    case "warning_resolved":
      note(t("warningResolved"));
      break;
    case "warning_acknowledged":
      note(t("warningKept"), "warning");
      break;
    case "workspace_undo":
      note(t("undo", { detail: event.detail }), event.status === "restored" ? "" : "warning");
      break;
    case "tool_calls_deduplicated":
      note(t("deduplicated", { count: event.dropped }));
      break;
    case "tool_calls_truncated":
      note(t("truncated", { limit: event.limit }), "warning");
      break;
    case "plan_updated":
      renderPlan(event);
      break;
  }
}
