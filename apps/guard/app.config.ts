import type { ExpoConfig } from "expo/config";

const APP_NAME = process.env.APP_NAME ?? "GuardOps";

const config: ExpoConfig = {
  name: APP_NAME,
  slug: "guardops-guard",
  scheme: "guardops",
  version: "0.0.1",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  android: {
    // Edge-to-edge is always on from Expo SDK 54+, so there is no flag for it any more.
    package: "app.guardops.guard",
  },
  ios: {
    bundleIdentifier: "app.guardops.guard",
    supportsTablet: false,
  },
  web: { bundler: "metro", output: "single" },
  plugins: ["expo-router"],
  experiments: { typedRoutes: true },
};

export default config;
