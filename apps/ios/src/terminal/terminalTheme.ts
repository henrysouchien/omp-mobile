/** The 16 ANSI colors in order (black, red, green, yellow, blue, magenta, cyan, white, then bright). */
export type TerminalPalette = readonly [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

export type TerminalTheme = {
  background: string;
  foreground: string;
  /** Secondary text drawn by the app over the terminal canvas (attach skeleton). */
  mutedForeground: string;
  cursor: string;
  selection: string;
  palette: TerminalPalette;
  fontSize: number;
};

// T3 Code mobile terminal: canvas/text/cursor/selection from the default T3 theme palette
// (t3code packages/shared/src/themePalettes.ts), ANSI colors from its Pierre terminal palette
// (t3code apps/mobile/src/features/terminal/terminalTheme.ts:40-94). Bright = normal, as in T3.
const PIERRE_DARK_PALETTE: TerminalPalette = [
  "#141415",
  "#ff2e3f",
  "#0dbe4e",
  "#ffca00",
  "#009fff",
  "#c635e4",
  "#08c0ef",
  "#c6c6c8",
  "#141415",
  "#ff2e3f",
  "#0dbe4e",
  "#ffca00",
  "#009fff",
  "#c635e4",
  "#08c0ef",
  "#c6c6c8",
];

const PIERRE_LIGHT_PALETTE: TerminalPalette = [
  "#1F1F21",
  "#ff2e3f",
  "#0dbe4e",
  "#ffca00",
  "#009fff",
  "#c635e4",
  "#08c0ef",
  "#c6c6c8",
  "#1F1F21",
  "#ff2e3f",
  "#0dbe4e",
  "#ffca00",
  "#009fff",
  "#c635e4",
  "#08c0ef",
  "#c6c6c8",
];

export const TERMINAL_THEME_DARK: TerminalTheme = {
  background: "#0a0a0a",
  foreground: "#f5f5f5",
  mutedForeground: "#8E8E95",
  cursor: "#b4cbff",
  selection: "#343a47",
  palette: PIERRE_DARK_PALETTE,
  fontSize: 13,
};

export const TERMINAL_THEME_LIGHT: TerminalTheme = {
  background: "#fcfcfc",
  foreground: "#27272a",
  mutedForeground: "#8E8E95",
  cursor: "#26384e",
  selection: "#d0d6dd",
  palette: PIERRE_LIGHT_PALETTE,
  fontSize: 13,
};
