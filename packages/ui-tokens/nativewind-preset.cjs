/**
 * Tailwind preset for NativeWind (apps/guard). Reads the built tokens so web and mobile share values.
 * Requires `pnpm --filter @guardops/ui-tokens build` (turbo runs it automatically).
 */
const {
  palette,
  status,
  surface,
  defaultBrand,
  spacing,
  radii,
  typography,
} = require("./dist/index.cjs");

const px = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, `${v}px`]));

const statusColors = (theme) =>
  Object.fromEntries(
    Object.entries(status[theme]).map(([k, c]) => [
      k,
      { DEFAULT: c.solid, on: c.onSolid, bg: c.bg, fg: c.fg, border: c.border },
    ]),
  );

module.exports = {
  theme: {
    extend: {
      colors: {
        navy: palette.navy,
        slate: palette.slate,
        status: statusColors("light"),
        "status-dark": statusColors("dark"),
        surface: surface.light,
        "surface-dark": surface.dark,
        primary: {
          DEFAULT: defaultBrand.light.primary,
          foreground: defaultBrand.light.primaryForeground,
        },
      },
      spacing: px(spacing),
      borderRadius: px(radii),
      fontSize: px(typography.size),
    },
  },
};
