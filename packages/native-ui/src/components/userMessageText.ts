import { boundedTextEnd, textChunks, TEXT_CHUNK_CHARS, TEXT_CHUNK_LINES } from "./textChunks";

export const USER_MESSAGE_PREVIEW_CHARS = 600;
export const USER_MESSAGE_PREVIEW_LINES = 8;
export const USER_MESSAGE_CHUNK_CHARS = TEXT_CHUNK_CHARS;
export const USER_MESSAGE_CHUNK_LINES = TEXT_CHUNK_LINES;

export function userMessagePreview(text: string): { readonly text: string; readonly collapsed: boolean } {
  const end = boundedTextEnd(text, 0, USER_MESSAGE_PREVIEW_CHARS, USER_MESSAGE_PREVIEW_LINES);
  return { text: text.slice(0, end), collapsed: end < text.length };
}

/**
 * Every native text view receives a bounded slice; concatenation is byte-for-byte lossless. A slice ends after a
 * line break where there is one, else after a sentence or a word: each slice is its own view and so starts a new
 * line, and a slice cut mid-word showed the word on two lines. Only a run with no whitespace is cut at the budget.
 */
export function userMessageChunks(text: string): string[] {
  return textChunks(text, { boundary: "prose" });
}

/**
 * A slice as its view shows it. The view after it starts a new line by itself, so the line break a slice ends
 * with would show as an empty line. Spaces at the very end go too: when the last line was exactly full, iOS laid
 * the view out one line too short for them and ended that line with an ellipsis, hiding its last words.
 */
export function userMessageChunkDisplay(chunk: string): string {
  const text = chunk.endsWith("\r\n") ? chunk.slice(0, -2) : chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk;
  return text.replace(/[ \t]+$/, "");
}
