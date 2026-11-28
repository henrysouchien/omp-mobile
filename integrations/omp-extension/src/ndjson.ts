/**
 * Splits a byte stream into newline-delimited frames. Decoding is streaming, so a multi-byte UTF-8 sequence
 * split across two socket reads is reassembled instead of becoming U+FFFD.
 */
export class LineDecoder {
  readonly #decoder = new TextDecoder("utf-8");
  #pending = "";

  /** Complete lines (without the trailing `\n`) that `chunk` finished; the unterminated tail is kept. */
  push(chunk: Uint8Array): string[] {
    const text = this.#decoder.decode(chunk, { stream: true });
    // Only the new text is searched: the pending tail is known to hold no newline.
    let newline = text.indexOf("\n");
    if (newline < 0) {
      this.#pending += text;
      return [];
    }
    const lines = [this.#pending + text.slice(0, newline)];
    let start = newline + 1;
    newline = text.indexOf("\n", start);
    while (newline >= 0) {
      lines.push(text.slice(start, newline));
      start = newline + 1;
      newline = text.indexOf("\n", start);
    }
    this.#pending = text.slice(start);
    return lines;
  }

  /** UTF-16 length of the unterminated tail (for frame size limits). */
  get pendingLength(): number {
    return this.#pending.length;
  }
}
