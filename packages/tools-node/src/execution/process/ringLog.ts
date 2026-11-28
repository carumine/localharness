/**
 * Bounded output capture. A chatty dev server must neither exhaust host memory
 * nor silently lose the fact that output was dropped, so the ring keeps
 * absolute offsets: a reader that fell behind is told how many chars it lost
 * instead of receiving a spliced text that looks continuous.
 */

/** Retained chars per stream (ring, drop-oldest). */
const RING_CAPACITY = 262_144;
/** Chars handed to the model per stream per read call. */
const READ_PAGE_CHARS = 8_192;

/**
 * Drop-oldest text ring with absolute offsets. `total` counts every char
 * ever appended; a reader whose cursor fell behind the retained window is
 * told exactly how many chars it lost instead of receiving a spliced text
 * that looks continuous.
 */
export class RingLog {
  private text = "";
  /** Absolute offset of text[0]. */
  private start = 0;

  constructor(private readonly capacity = RING_CAPACITY) {}

  get total(): number {
    return this.start + this.text.length;
  }

  append(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.capacity) {
      const drop = this.text.length - this.capacity;
      this.text = this.text.slice(drop);
      this.start += drop;
    }
  }

  /** Read one bounded page starting at an absolute cursor. */
  readFrom(cursor: number): {
    text: string;
    nextCursor: number;
    droppedChars: number;
  } {
    const from = Math.max(cursor, this.start);
    const page = this.text.slice(from - this.start, from - this.start + READ_PAGE_CHARS);
    return {
      text: page,
      nextCursor: from + page.length,
      droppedChars: from - cursor,
    };
  }

  /**
   * All retained text from an absolute cursor onwards — the matching view,
   * as opposed to readFrom's model-facing page. `from` is where the returned
   * text actually starts: greater than `cursor` means the ring dropped chars
   * that no watch can ever match.
   */
  sliceFrom(cursor: number): { text: string; from: number } {
    const from = Math.max(cursor, this.start);
    return { text: this.text.slice(from - this.start), from };
  }
}
