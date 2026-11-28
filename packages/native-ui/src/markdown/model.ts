/**
 * Render-ready markdown model. Pure data; no React Native imports so it runs under `bun test`.
 *
 * Top-level blocks carry their source offset: `key` is derived from it so a streaming append keeps
 * earlier blocks' identity (T3 `nativeMarkdownNodePosition`), and unchanged blocks are the same
 * object across parses so memoized views skip re-rendering.
 */

export type MarkdownInline =
  | { readonly kind: "text"; readonly text: string }
  /** Source newline inside a paragraph. Assistant prose renders a space; user bubbles keep the break. */
  | { readonly kind: "softBreak" }
  | { readonly kind: "hardBreak" }
  | { readonly kind: "strong"; readonly children: readonly MarkdownInline[] }
  | { readonly kind: "emphasis"; readonly children: readonly MarkdownInline[] }
  | { readonly kind: "strikethrough"; readonly children: readonly MarkdownInline[] }
  | { readonly kind: "code"; readonly text: string }
  | {
      readonly kind: "link";
      readonly href: string;
      readonly title: string | null;
      readonly children: readonly MarkdownInline[];
    }
  /** Images render as their alt text only. */
  | { readonly kind: "image"; readonly href: string; readonly alt: string; readonly title: string | null }
  /**
   * A workspace file reference: a link whose destination is a file path, or inline code that is one path
   * (T3 `resolveMarkdownLinkPresentation`). `path` is as authored minus any position suffix (relative, `~/`,
   * absolute, or a `local://` URL; the host resolves it). `label` is the basename plus any `:line[:column]`,
   * which `line`/`column` carry as numbers (from `:12:3` or `#L12C3`).
   */
  | {
      readonly kind: "file";
      readonly path: string;
      readonly label: string;
      readonly line?: number;
      readonly column?: number;
    };

/** What a file chip press reports: the authored path and the position it cites. */
export interface FileTarget {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

export type TableAlign = "left" | "center" | "right" | null;

export interface MarkdownListItem {
  readonly key: string;
  /** `null` for a plain item; boolean for a GFM task-list item. */
  readonly checked: boolean | null;
  readonly blocks: readonly MarkdownBlock[];
}

export type MarkdownBlockBody =
  | { readonly kind: "paragraph"; readonly inlines: readonly MarkdownInline[] }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly inlines: readonly MarkdownInline[] }
  | {
      readonly kind: "code";
      /** First word of the fence info string; `null` for indented code or a bare fence. */
      readonly language: string | null;
      readonly code: string;
      /** False while a streaming fence has not been closed yet. */
      readonly closed: boolean;
    }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly MarkdownListItem[];
    }
  | { readonly kind: "blockquote"; readonly blocks: readonly MarkdownBlock[] }
  | { readonly kind: "rule" }
  | {
      readonly kind: "table";
      readonly align: readonly TableAlign[];
      readonly header: readonly (readonly MarkdownInline[])[];
      readonly rows: readonly (readonly (readonly MarkdownInline[])[])[];
    }
  /** Raw HTML block, flattened to literal text (T3 does the same). */
  | { readonly kind: "html"; readonly text: string };

export type MarkdownBlock = MarkdownBlockBody & {
  /** Stable React key: `kind@offset` at top level, `kind:index` when nested. */
  readonly key: string;
};

/** A document-level block with its span in the normalized source. */
export type MarkdownTopBlock = MarkdownBlock & {
  readonly offset: number;
  /** Exclusive end offset. */
  readonly end: number;
};

export type MarkdownBlockKind = MarkdownBlock["kind"];
