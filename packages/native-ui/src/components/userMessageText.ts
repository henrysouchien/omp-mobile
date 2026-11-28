import { boundedTextEnd, textChunks, TEXT_CHUNK_CHARS, TEXT_CHUNK_LINES } from "./textChunks";

export const USER_MESSAGE_PREVIEW_CHARS = 600;
export const USER_MESSAGE_PREVIEW_LINES = 8;
export const USER_MESSAGE_CHUNK_CHARS = TEXT_CHUNK_CHARS;
export const USER_MESSAGE_CHUNK_LINES = TEXT_CHUNK_LINES;

export function userMessagePreview(text: string): { readonly text: string; readonly collapsed: boolean } {
  const end = boundedTextEnd(text, 0, USER_MESSAGE_PREVIEW_CHARS, USER_MESSAGE_PREVIEW_LINES);
  return { text: text.slice(0, end), collapsed: end < text.length };
}

/** Every native text view receives a bounded slice; concatenation is byte-for-byte lossless. */
export function userMessageChunks(text: string): string[] {
  return textChunks(text, { boundary: "hard" });
}
