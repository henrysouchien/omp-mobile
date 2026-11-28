import { Platform, type TextStyle } from "react-native";

/**
 * T3-parity design tokens (stock "t3-code" theme).
 * Source: T3 Code’s
 * packages/shared/src/themePalettes.ts and
 * apps/mobile/generated-uniwind-default-theme-variables.json.
 * Blue (`primary`) is reserved for send, links, focus, and selected controls.
 */

export type ColorScheme = "light" | "dark";

export interface ThemeColors {
  /** Screen background. */
  readonly canvas: string;
  /** Status bar / window chrome. */
  readonly chrome: string;
  /** Card surface, used only when a control needs a lift. */
  readonly surface: string;
  readonly surfaceRaised: string;
  /** Filled grouped cards (settings groups, chips). */
  readonly grouped: string;
  /** Drawer / sidebar: one step darker than canvas. */
  readonly drawer: string;
  /** Pressed / hover row fill. */
  readonly rowHover: string;
  readonly rowSelected: string;
  /** Quiet secondary fill (blockquotes, secondary buttons). */
  readonly subtle: string;

  readonly text: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly placeholder: string;
  readonly icon: string;
  readonly iconMuted: string;
  readonly chevron: string;

  readonly border: string;
  /** Hairline divider: border @ 55%. */
  readonly separator: string;
  readonly inputBackground: string;
  readonly inputBorder: string;

  readonly primary: string;
  readonly primaryHover: string;
  /** Primary used as text on canvas (links). */
  readonly primaryText: string;
  readonly primaryForeground: string;
  readonly focus: string;
  /** Selected choice fill: primary @ 10% (T3 `bg-primary/10` option rows). */
  readonly primarySelectedSurface: string;

  readonly userBubble: string;
  readonly userBubbleForeground: string;
  readonly userBubbleForegroundMuted: string;

  readonly codeBg: string;
  readonly codeFg: string;
  /** Fill behind inline mono text outside markdown (T3 markdown inline `code` has no fill). */
  readonly inlineCodeBg: string;
  /** Inline `code` text: foreground-secondary, as T3 markdown. */
  readonly inlineCodeFg: string;

  /** T3 `--color-md-link`. */
  readonly markdownLink: string;
  /** Blockquote bar (T3 `--color-md-blockquote-border`). */
  readonly markdownQuoteBorder: string;
  /** Horizontal rule, table and fence borders (T3 `--color-md-hr`). */
  readonly markdownRule: string;
  /** File chip fill: T3 mention accent #0096af at 11% (nativeMarkdownText.ts:14; T3ContextChip.h:140). */
  readonly markdownFileChipBg: string;
  /** File chip label: 22% accent over the body color (T3ContextChip.h:133). */
  readonly markdownFileChipFg: string;
  /** File chip 1pt border: 34% accent over the divider color (T3ContextChip.h:134; NativeMarkdownSelectableText.tsx:247). */
  readonly markdownFileChipBorder: string;
  /** Inline `code` fill inside the user bubble (T3 `--color-md-user-code-bg`). */
  readonly userInlineCodeBg: string;
  /** Fenced code fill inside the user bubble (T3 `--color-md-user-fence-bg`). */
  readonly userFenceBg: string;

  readonly error: string;
  readonly errorFg: string;
  readonly errorSurface: string;
  readonly warning: string;
  readonly warningFg: string;
  readonly warningSurface: string;
  readonly updateFg: string;
  readonly updateSurface: string;
  readonly successFg: string;
  readonly successSurface: string;

  readonly terminalBg: string;
  readonly terminalFg: string;
  readonly terminalCursor: string;
  readonly terminalSelection: string;
  readonly terminalScrollbar: string;

  readonly diffAdditionFg: string;
  readonly diffDeletionFg: string;

  /** Translucent header: canvas @ 97%. */
  readonly header: string;
  /** Sheets: chrome @ 98%. */
  readonly sheet: string;
  readonly composerPanel: string;
  readonly composerSurface: string;
  readonly composerBorder: string;
  readonly glassSurface: string;
  readonly glassFallback: string;
  readonly glassTint: string;
  readonly backdrop: string;
  readonly shadow: string;
}

export const t3CodeLightColors: ThemeColors = {
  canvas: "#fcfcfc",
  chrome: "#fcfcfc",
  surface: "#ffffff",
  surfaceRaised: "#fcfcfc",
  grouped: "#f4f4f5",
  drawer: "#fafafa",
  rowHover: "#f4f4f5",
  rowSelected: "#ffffff",
  subtle: "#fafafa",

  text: "#27272a",
  textSecondary: "#6f6f79",
  textMuted: "#71717b",
  placeholder: "#71717b",
  icon: "#27272a",
  iconMuted: "#71717b",
  chevron: "rgba(113, 113, 123, 0.42)",

  border: "#e4e4e7",
  separator: "rgba(228, 228, 231, 0.55)",
  inputBackground: "#ffffff",
  inputBorder: "#d4d4d8",

  primary: "#1b4ed8",
  primarySelectedSurface: "rgba(27, 78, 216, 0.1)",
  primaryHover: "#3160db",
  primaryText: "#1b4ed8",
  primaryForeground: "#ffffff",
  focus: "#1b4ed8",

  userBubble: "#efeff1",
  userBubbleForeground: "#27272a",
  userBubbleForegroundMuted: "rgba(39, 39, 42, 0.78)",

  codeBg: "#ffffff",
  codeFg: "#27272a",
  inlineCodeBg: "#f4f4f5",
  inlineCodeFg: "#6f6f79",

  markdownLink: "#1b4ed8",
  markdownQuoteBorder: "#e4e4e7",
  markdownRule: "#e4e4e7",
  markdownFileChipBg: "rgba(0, 150, 175, 0.11)",
  markdownFileChipFg: "#1e3f47",
  markdownFileChipBorder: "#96c9d4",
  userInlineCodeBg: "rgba(39, 39, 42, 0.18)",
  userFenceBg: "rgba(0, 0, 0, 0.16)",

  error: "#fb2c36",
  errorFg: "#c10007",
  errorSurface: "#fcebec",
  warning: "#fe9a00",
  warningFg: "#bb4d00",
  warningSurface: "#fcf4e8",
  updateFg: "#1b4ed8",
  updateSurface: "#e0e6f7",
  // emerald-600 text; surface is emerald-500 @ 12% (digest gives the text family only).
  successFg: "#059669",
  successSurface: "rgba(16, 185, 129, 0.12)",

  terminalBg: "#fcfcfc",
  terminalFg: "#27272a",
  terminalCursor: "#26384e",
  terminalSelection: "#d0d6dd",
  terminalScrollbar: "#d6d6d6",

  // emerald-600 / red-600
  diffAdditionFg: "#059669",
  diffDeletionFg: "#dc2626",

  header: "rgba(252, 252, 252, 0.97)",
  sheet: "rgba(252, 252, 252, 0.98)",
  composerPanel: "rgba(252, 252, 252, 0.88)",
  composerSurface: "rgba(244, 244, 245, 0.94)",
  composerBorder: "rgba(228, 228, 231, 0.8)",
  glassSurface: "rgba(255, 255, 255, 0.74)",
  glassFallback: "rgba(244, 244, 245, 0.94)",
  glassTint: "rgba(255, 255, 255, 0.22)",
  backdrop: "rgba(0, 0, 0, 0.22)",
  shadow: "#000000",
};

export const t3CodeDarkColors: ThemeColors = {
  canvas: "#0a0a0a",
  chrome: "#0a0a0a",
  surface: "#111111",
  surfaceRaised: "#111111",
  grouped: "#1a1b1b",
  drawer: "#000000",
  rowHover: "#141414",
  rowSelected: "#1a1b1b",
  subtle: "#111111",

  text: "#f5f5f5",
  textSecondary: "#838383",
  textMuted: "#818181",
  placeholder: "#838383",
  icon: "#f5f5f5",
  iconMuted: "#818181",
  chevron: "rgba(129, 129, 129, 0.42)",

  border: "#191919",
  separator: "rgba(25, 25, 25, 0.55)",
  inputBackground: "#111111",
  inputBorder: "#1e1e1e",

  primary: "#346bf1",
  primarySelectedSurface: "rgba(52, 107, 241, 0.1)",
  primaryHover: "#3061d9",
  primaryText: "#4b7cf3",
  primaryForeground: "#ffffff",
  focus: "#346bf1",

  userBubble: "#161616",
  userBubbleForeground: "#f5f5f5",
  userBubbleForegroundMuted: "rgba(245, 245, 245, 0.78)",

  codeBg: "#111111",
  codeFg: "#f5f5f5",
  inlineCodeBg: "#1a1b1b",
  inlineCodeFg: "#838383",

  markdownLink: "#3b70f1",
  markdownQuoteBorder: "#191919",
  markdownRule: "#191919",
  markdownFileChipBg: "rgba(0, 150, 175, 0.11)",
  markdownFileChipFg: "#bfe0e6",
  markdownFileChipBorder: "#10444c",
  userInlineCodeBg: "rgba(245, 245, 245, 0.18)",
  userFenceBg: "rgba(0, 0, 0, 0.28)",

  error: "#fb414a",
  errorFg: "#ff6467",
  errorSurface: "#301214",
  warning: "#fe9a00",
  warningFg: "#ffb900",
  warningSurface: "#312108",
  updateFg: "#51a2ff",
  updateSurface: "#121b34",
  // emerald-400 text; surface is emerald-400 @ 12%.
  successFg: "#34d399",
  successSurface: "rgba(52, 211, 153, 0.12)",

  terminalBg: "#0a0a0a",
  terminalFg: "#f5f5f5",
  terminalCursor: "#b4cbff",
  terminalSelection: "#343a47",
  terminalScrollbar: "#222222",

  // emerald-400 / red-400
  diffAdditionFg: "#34d399",
  diffDeletionFg: "#f87171",

  header: "rgba(10, 10, 10, 0.97)",
  sheet: "rgba(10, 10, 10, 0.98)",
  composerPanel: "rgba(10, 10, 10, 0.92)",
  composerSurface: "rgba(26, 27, 27, 0.9)",
  composerBorder: "rgba(25, 25, 25, 0.8)",
  glassSurface: "rgba(17, 17, 17, 0.74)",
  glassFallback: "rgba(26, 27, 27, 0.9)",
  glassTint: "rgba(17, 17, 17, 0.22)",
  backdrop: "rgba(0, 0, 0, 0.48)",
  shadow: "#000000",
};

/** Mobile rem is 14px, so one spacing unit is 3.5px. Keys mirror Tailwind steps. */
export const SPACE_UNIT = 3.5;

export const space = {
  0: 0,
  0.5: 1.75,
  1: 3.5,
  1.5: 5.25,
  2: 7,
  2.5: 8.75,
  3: 10.5,
  3.5: 12.25,
  4: 14,
  5: 17.5,
  6: 21,
  8: 28,
} as const;

export const layout = {
  gutterPhone: 12,
  gutterWide: 20,
  sidebarInset: 8,
  sidebarRowInset: 10,
  commandInset: 16,
  floatingInset: 12,
  topbar: 52,
  hit: 44,
  iconSlot: 24,
  workRowMin: 28,
  userBubbleMaxWidth: "85%",
  composerControlMaxWidth: 190,
  sendButton: 30,
  keyChipHeight: 36,
  /** Terminal key chip hit frame; the 36pt chip is centered inside it. */
  keyChipHit: 44,
} as const;

export const radii = {
  base: 10,
  sm: 6,
  md: 8,
  lg: 10,
  xl: 14,
  "2xl": 18,
  "3xl": 22,
  control: 8,
  userBubble: 20,
  composerExpanded: 26,
  composerCapsule: 27,
  groupedCard: 24,
  /** T3 cards that replace or sit above the composer (PendingUserInputCard / PendingApprovalCard `rounded-[20px]`). */
  requestCard: 20,
  dialog: 24,
  sidebarRow: 12,
  imageInBubble: 14,
  emptyCard: 22,
  pill: 999,
} as const;

export interface TypeStep {
  readonly fontSize: number;
  readonly lineHeight: number;
}

export const typeScale = {
  micro: { fontSize: 11, lineHeight: 14 },
  caption: { fontSize: 12, lineHeight: 16 },
  label: { fontSize: 13, lineHeight: 17 },
  footnote: { fontSize: 14, lineHeight: 19 },
  body: { fontSize: 16, lineHeight: 23 },
  headline: { fontSize: 18, lineHeight: 23 },
  title: { fontSize: 21, lineHeight: 28 },
  largeTitle: { fontSize: 26, lineHeight: 32 },
  display: { fontSize: 30, lineHeight: 36 },
} as const satisfies Record<string, TypeStep>;

export type TypeVariant = keyof typeof typeScale;

/** Dense code surfaces (diffs, tool output). Markdown fences use `markdownType`. */
export const codeSurface = {
  fontSize: 12,
  lineHeight: 22,
  blockLineHeight: 18,
  gutterWidth: 46,
  padding: 7,
  lineNumberFontSize: 11,
} as const;

/**
 * Markdown typography and rhythm at the 16pt body size, from T3's iOS native renderer: sizes from
 * `resolveMarkdownFontSizes` (appearancePreferences.ts:154-172), spacing from `appendDocumentBlock` and
 * `nativeMarkdownChunkSpacing` (t3-markdown-text nativeMarkdownText.ts:760-943). Fenced code is 13/19 there.
 */
export const markdownType = {
  headingFontSizes: [21, 19, 17, 15, 15, 15],
  codeFontSize: 13,
  codeLineHeight: 19,
  /** Inline `code`: body − 2 (NativeMarkdownSelectableText.tsx:161-162). */
  inlineCodeFontSize: 14,
  /** File chip label: 0.8 × body, medium (NativeMarkdownSelectableText.tsx:245; T3ContextChip.h:102-107). */
  fileChipFontSize: 13,
  /** Above a heading that follows other content (nativeMarkdownText.ts:773, 933-935). */
  headingSpaceBefore: 20,
  /** Below a heading (nativeMarkdownText.ts:773, 936-938). */
  headingSpaceAfter: 10,
  /** Between adjacent text blocks: paragraphs and plain lists (nativeMarkdownText.ts:773, 939-941). */
  textBlockSpace: 12,
  /** Around code, quote, table, rule and HTML blocks (nativeMarkdownText.ts:942). */
  richBlockSpace: 14,
  /** Between items of a plain list: the marker paragraph's spacing (nativeMarkdownText.ts:597). */
  listItemSpace: 2,
  tableCellMinWidth: 72,
  tableCellMaxWidth: 240,
} as const;

export const fonts = {
  /** SF Pro on iOS via the system font. */
  sans: Platform.select({ ios: "System", android: "sans-serif", default: "System" }),
  mono: Platform.select({ ios: "Menlo", android: "monospace", default: "Menlo" }),
} as const;

export const fontWeights = {
  regular: "400",
  medium: "500",
  bold: "700",
  extrabold: "800",
} as const satisfies Record<string, TextStyle["fontWeight"]>;

export type FontWeightName = keyof typeof fontWeights;

export const motion = {
  composerMorph: 220,
  colorTransition: 200,
  rowEnter: 210,
  disclosure: 180,
  /** Send ↔ steer ↔ stop cross-fade. */
  actionSwap: 160,
  statusPulse: 2000,
  statusPulseMinOpacity: 0.5,
  shimmerWidth: 72,
  shimmerSweep: 1350,
  shimmerPause: 1450,
  skeletonCycle: 2400,
  pressedOpacity: 0.7,
  /** cubic-bezier control points for drawers. */
  easeDrawer: [0.32, 0.72, 0, 1],
} as const;

export interface ShadowToken {
  readonly shadowColor: string;
  readonly shadowOpacity: number;
  readonly shadowRadius: number;
  readonly shadowOffset: { readonly width: number; readonly height: number };
}

const noShadow: ShadowToken = {
  shadowColor: "transparent",
  shadowOpacity: 0,
  shadowRadius: 0,
  shadowOffset: { width: 0, height: 0 },
};

export interface Theme {
  readonly scheme: ColorScheme;
  readonly colors: ThemeColors;
  readonly space: typeof space;
  readonly layout: typeof layout;
  readonly radii: typeof radii;
  readonly type: typeof typeScale;
  readonly codeSurface: typeof codeSurface;
  readonly markdown: typeof markdownType;
  readonly fonts: typeof fonts;
  readonly fontWeights: typeof fontWeights;
  readonly motion: typeof motion;
  /** Dark mode separates with 1px borders, not drop shadows. */
  readonly shadows: { readonly composer: ShadowToken; readonly glass: ShadowToken };
}

const sharedTokens = {
  space,
  layout,
  radii,
  type: typeScale,
  codeSurface,
  markdown: markdownType,
  fonts,
  fontWeights,
  motion,
} as const;

export const t3CodeLight: Theme = {
  scheme: "light",
  colors: t3CodeLightColors,
  ...sharedTokens,
  shadows: {
    // 0 6px 28px rgba(0,0,0,0.15); RN shadowRadius approximates blur / 2.
    composer: {
      shadowColor: "#000000",
      shadowOpacity: 0.15,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 6 },
    },
    glass: {
      shadowColor: "#000000",
      shadowOpacity: 0.08,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 7 },
    },
  },
};

export const t3CodeDark: Theme = {
  scheme: "dark",
  colors: t3CodeDarkColors,
  ...sharedTokens,
  shadows: { composer: noShadow, glass: noShadow },
};

export function themeForScheme(scheme: ColorScheme): Theme {
  return scheme === "dark" ? t3CodeDark : t3CodeLight;
}
