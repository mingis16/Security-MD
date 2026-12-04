/**
 * Design tokens — the single source of truth for web (Tailwind) and mobile (NativeWind / RN theme).
 * Spec §5.1: 8-pt grid, one typeface, fixed status colours that agency branding can NEVER override.
 */

/** Raw palette. Values are checked for WCAG 2.2 AA contrast in test/tokens.test.ts. */
export const palette = {
  white: "#FFFFFF",
  black: "#000000",
  slate: {
    50: "#F8FAFC",
    100: "#F1F5F9",
    200: "#E2E8F0",
    300: "#CBD5E1",
    400: "#94A3B8",
    500: "#64748B",
    600: "#475569",
    700: "#334155",
    800: "#1E293B",
    900: "#0F172A",
    950: "#020617",
  },
  navy: {
    50: "#EEF4FF",
    100: "#DAE6FF",
    200: "#BCD2FF",
    300: "#8EB4FF",
    400: "#598BFF",
    500: "#3366F5",
    600: "#1F4FE0",
    700: "#1A3FB5",
    800: "#1B378F",
    900: "#1C3271",
    950: "#141F45",
  },
  green: {
    50: "#ECFDF3",
    100: "#D1FADF",
    500: "#22C55E",
    600: "#15803D",
    700: "#166534",
    900: "#0B3B1F",
  },
  amber: {
    50: "#FFFBEB",
    100: "#FEF3C7",
    500: "#F59E0B",
    600: "#B45309",
    700: "#92400E",
    900: "#4A2306",
  },
  red: {
    50: "#FEF2F2",
    100: "#FEE2E2",
    500: "#F87171",
    600: "#DC2626",
    700: "#B91C1C",
    900: "#5C1010",
  },
} as const;

/**
 * Status colours — fixed meanings across the whole product (§5.1).
 * green = done/OK/go · amber = wait/warning · red = problem/stop/emergency · grey = not available yet.
 * `solid` = filled button/pin, `onSolid` = text on it, `bg`/`fg` = soft chip, `border` = outline.
 */
export const status = {
  light: {
    ok: {
      solid: palette.green[600],
      onSolid: palette.white,
      bg: palette.green[50],
      fg: palette.green[700],
      border: palette.green[600],
    },
    warn: {
      solid: palette.amber[500],
      onSolid: palette.slate[950],
      bg: palette.amber[50],
      fg: palette.amber[700],
      border: palette.amber[500],
    },
    danger: {
      solid: palette.red[600],
      onSolid: palette.white,
      bg: palette.red[50],
      fg: palette.red[700],
      border: palette.red[600],
    },
    idle: {
      solid: palette.slate[400],
      onSolid: palette.slate[950],
      bg: palette.slate[100],
      fg: palette.slate[600],
      border: palette.slate[300],
    },
  },
  dark: {
    ok: {
      solid: palette.green[500],
      onSolid: palette.slate[950],
      bg: palette.green[900],
      fg: palette.green[100],
      border: palette.green[500],
    },
    warn: {
      solid: palette.amber[500],
      onSolid: palette.slate[950],
      bg: palette.amber[900],
      fg: palette.amber[100],
      border: palette.amber[500],
    },
    danger: {
      solid: palette.red[500],
      onSolid: palette.slate[950],
      bg: palette.red[900],
      fg: palette.red[100],
      border: palette.red[500],
    },
    idle: {
      solid: palette.slate[500],
      onSolid: palette.white,
      bg: palette.slate[800],
      fg: palette.slate[300],
      border: palette.slate[600],
    },
  },
} as const;

export type StatusKind = keyof (typeof status)["light"];
export const STATUS_KINDS = [
  "ok",
  "warn",
  "danger",
  "idle",
] as const satisfies readonly StatusKind[];

/** Neutral surface colours (backgrounds, text, borders) per theme. */
export const surface = {
  light: {
    background: palette.slate[50],
    card: palette.white,
    foreground: palette.slate[900],
    muted: palette.slate[100],
    mutedForeground: palette.slate[600],
    border: palette.slate[200],
    input: palette.slate[300],
    ring: palette.navy[500],
  },
  dark: {
    background: palette.slate[950],
    card: palette.slate[900],
    foreground: palette.slate[50],
    muted: palette.slate[800],
    mutedForeground: palette.slate[400],
    border: palette.slate[800],
    input: palette.slate[700],
    ring: palette.navy[400],
  },
} as const;

/** Brand colour — the ONLY colour an agency may override (plus its logo). */
export const defaultBrand = {
  light: { primary: palette.navy[700], primaryForeground: palette.white },
  dark: { primary: palette.navy[400], primaryForeground: palette.slate[950] },
} as const;

/** 8-pt spacing grid. Keys are steps; values are px (web) / dp (mobile). */
export const spacing = {
  0: 0,
  0.5: 4,
  1: 8,
  1.5: 12,
  2: 16,
  3: 24,
  4: 32,
  5: 40,
  6: 48,
  8: 64,
  10: 80,
  12: 96,
} as const;

export const radii = { sm: 6, md: 10, lg: 14, xl: 20, full: 9999 } as const;

/** Type scale (px / sp). Guard app minimums: body ≥ 18, key numbers ≥ 28 (§5.2). */
export const typography = {
  fontFamily: {
    web: "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
    mobile: "System",
  },
  size: {
    xs: 12,
    sm: 14,
    base: 16,
    lg: 18,
    xl: 20,
    "2xl": 24,
    "3xl": 28,
    "4xl": 36,
    "5xl": 48,
  },
  weight: { regular: "400", medium: "500", semibold: "600", bold: "700", black: "800" },
} as const;

/** Guard app sizing rules (§5.2). */
export const guardApp = {
  minButtonHeight: 64,
  giantButtonHeight: 140,
  minBodyText: 18,
  minKeyNumberText: 28,
  minTouchTarget: 48,
  screenGutter: 16,
} as const;

export const tokens = {
  palette,
  status,
  surface,
  defaultBrand,
  spacing,
  radii,
  typography,
  guardApp,
} as const;
export type Tokens = typeof tokens;
