import { guardApp, status, surface, defaultBrand, type StatusKind } from "@guardops/ui-tokens";
import { useColorScheme } from "react-native";

/** Raw token values for places className can't reach (SVG strokes, icon colours). */
export function useTokens() {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  return {
    scheme,
    status: status[scheme],
    surface: surface[scheme],
    brand: defaultBrand[scheme],
    sizes: guardApp,
  } as const;
}

export type { StatusKind };
