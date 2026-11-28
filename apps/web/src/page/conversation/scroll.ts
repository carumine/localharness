/**
 * Tail-following that a reader can win.
 *
 * Scrolling up, or a wheel gesture in that direction, stops the log from
 * yanking itself back down mid-turn; the "jump to bottom" button re-arms it.
 */
import { log, toBottom } from "../core/dom.js";
import { session } from "../core/state.js";

let followingTail = true;

function atBottom(): boolean {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

export function follow(): void {
  if (followingTail) log.scrollTop = log.scrollHeight;
  else if (session.busy) toBottom.classList.add("has-new");
}

export function pinToBottom(): void {
  followingTail = true;
  toBottom.hidden = true;
  toBottom.classList.remove("has-new");
  log.scrollTop = log.scrollHeight;
}

/** Both listeners are passive because neither cancels the scroll it observes. */
export function wireScroll(): void {
  log.addEventListener("scroll", () => {
    followingTail = atBottom();
    toBottom.hidden = followingTail;
    if (followingTail) toBottom.classList.remove("has-new");
  }, { passive: true });
  log.addEventListener("wheel", (event) => {
    if (event.deltaY < 0) followingTail = false;
  }, { passive: true });
  toBottom.addEventListener("click", pinToBottom);
}
