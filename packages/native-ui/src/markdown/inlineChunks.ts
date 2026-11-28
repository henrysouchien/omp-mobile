import { textChunks, type TextChunkOptions } from "../components/textChunks";
import type { MarkdownInline } from "./model";

// At 27 chars/line and 36pt × 1.6 prose scaling, 2400 chars stay near 3200pt.
export const MARKDOWN_TEXT_CHUNK_BUDGETS = {
  prose: { maxChars: 2400, maxLines: 80 },
  narrow: { maxChars: 600, maxLines: 24 },
} as const;

type Variant = "assistant" | "user";
type InlineLeaf = Exclude<MarkdownInline, { readonly children: readonly MarkdownInline[] }>;

function leafText(run: InlineLeaf, variant: Variant): string {
  switch (run.kind) {
    case "text":
    case "code":
      return run.text;
    case "softBreak":
      return variant === "assistant" ? " " : "\n";
    case "hardBreak":
      return "\n";
    case "image":
      return run.alt || run.title || "Image";
    case "file":
      // An inline native view occupies one attachment character, regardless of its label.
      return "\uFFFC";
  }
}

/** Rendered text used for budgets and seam layout; file chips are atomic attachment characters. */
export function inlineText(runs: readonly MarkdownInline[], variant: Variant): string {
  const parts: string[] = [];
  function collect(children: readonly MarkdownInline[]): void {
    for (const run of children) {
      if ("children" in run) collect(run.children);
      else parts.push(leafText(run, variant));
    }
  }
  collect(runs);
  return parts.join("");
}

interface InlineGroup {
  readonly index: number;
  readonly runs: MarkdownInline[];
}

function append(groups: InlineGroup[], index: number, run: MarkdownInline): void {
  const previous = groups[groups.length - 1];
  if (previous?.index === index) previous.runs.push(run);
  else groups.push({ index, runs: [run] });
}

function sliceLeaf(run: InlineLeaf, text: string, start: number, end: number): InlineLeaf {
  if (start === 0 && end === text.length) return run;
  switch (run.kind) {
    case "text":
    case "code":
      return { ...run, text: text.slice(start, end) };
    case "image":
      // Keep the image's link/title metadata, but render only this part of its fallback label.
      return { ...run, alt: text.slice(start, end) };
    default:
      // Breaks and file attachments are one character and cannot straddle a boundary.
      return run;
  }
}

/**
 * Bound native inline text without flattening styles or links. Boundaries come from the combined
 * rendered string, so a grapheme spanning adjacent style nodes stays in one native view. All source
 * whitespace remains in the AST chunks, including newlines at seams; layout handles their overlap.
 */
export function inlineChunks(
  runs: readonly MarkdownInline[],
  variant: Variant,
  options?: TextChunkOptions,
): readonly (readonly MarkdownInline[])[] {
  const chunks = textChunks(inlineText(runs, variant), options);
  if (chunks.length <= 1) return [runs];

  let end = 0;
  const ends = chunks.map((chunk) => (end += chunk.length));
  let index = 0;
  let offset = 0;

  function partition(children: readonly MarkdownInline[]): InlineGroup[] {
    const groups: InlineGroup[] = [];
    for (const run of children) {
      if ("children" in run) {
        const childGroups = partition(run.children);
        if (childGroups.length === 0) {
          append(groups, index, run);
          continue;
        }
        for (const group of childGroups) {
          const unchanged = childGroups.length === 1
            && group.runs.length === run.children.length
            && group.runs.every((child, childIndex) => child === run.children[childIndex]);
          append(groups, group.index, unchanged ? run : { ...run, children: group.runs });
        }
        continue;
      }

      const text = leafText(run, variant);
      if (text.length === 0) {
        append(groups, index, run);
        continue;
      }
      for (let start = 0; start < text.length;) {
        const length = Math.min(text.length - start, ends[index]! - offset);
        append(groups, index, sliceLeaf(run, text, start, start + length));
        start += length;
        offset += length;
        if (offset === ends[index] && index < ends.length - 1) index++;
      }
    }
    return groups;
  }

  return partition(runs).map((group) => group.runs);
}
