import type { ExpoConfig } from "expo/config";

const APP_NAME = process.env.APP_NAME ?? "GuardOps";
/** Bump for every release; the API's MIN_GUARD_APP_VERSION forces older apps to update. */
const VERSION = "1.0.0";
/**
 * From `eas init` (RUNBOOK §2.1). Not a secret: paste it here and commit it, so EAS cloud builds see
 * it too (they don't get your local .env). EAS_PROJECT_ID overrides it.
 */
const EAS_PROJECT_ID: string | undefined = process.env.EAS_PROJECT_ID || undefined;

/**
 * Firebase file for phone pushes (Phase 7, RUNBOOK "Alerts and messages"). Not committed: set
 * GOOGLE_SERVICES_JSON to its path (e.g. ./google-services.json locally, or an EAS "file" secret).
 * Without it the build works, but guards get no pushes.
 */
// Plain http is allowed only when the build talks to a test server on a PC (http://…). Pilot and
// store builds use an https address, so they keep Android's default: https only.
const PLAIN_HTTP_TEST_SERVER = (process.env.EXPO_PUBLIC_API_URL ?? "").startsWith("http://");

const GOOGLE_SERVICES_FILE: string | undefined = process.env.GOOGLE_SERVICES_JSON || undefined;

const config: ExpoConfig = {
  name: APP_NAME,
  slug: "guardops-guard",
  scheme: "guardops",
  version: VERSION,
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  android: {
    // Edge-to-edge is always on from Expo SDK 54+, so there is no flag for it any more.
    package: "app.guardops.guard",
    versionCode: 1,
    // Microphone is allowed from Phase 5 (patrol voice notes, only if the company turns them on).
    // Shift tracking (Phase 6) runs as a location foreground service started while the app is open,
    // which needs only "while using the app" location — never "Allow all the time" (D-061).
    blockedPermissions: ["android.permission.ACCESS_BACKGROUND_LOCATION"],
    ...(GOOGLE_SERVICES_FILE && { googleServicesFile: GOOGLE_SERVICES_FILE }),
  },
  ios: {
    bundleIdentifier: "app.guardops.guard",
    supportsTablet: false,
  },
  web: { bundler: "metro", output: "single" },
  plugins: [
    "expo-router",
    [
      "expo-location",
      {
        locationWhenInUsePermission:
          "Your location is checked when you clock in, and shared with your company while you are on shift.",
        // Shift tracking: a foreground service with a visible notice, only while clocked in (D-061).
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: true,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission:
          "The camera takes a photo of your face when you clock in, scans patrol tags and takes patrol photos.",
        microphonePermission: false,
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission:
          "The microphone records a short voice note after a patrol, if you choose.",
        recordAudioAndroid: true,
      },
    ],
    [
      "expo-notifications",
      {
        // Local reminders only (patrol rounds). Push from the server arrives in Phase 7.
        color: "#0f172a",
      },
    ],
    "expo-sqlite",
    "expo-secure-store",
    [
      "expo-build-properties",
      {
        // Low-end phones: small APK (spec §5.2). R8 + resource shrinking; ARM only (no x86 emulator code).
        android: {
          enableMinifyInReleaseBuilds: true,
          enableShrinkResourcesInReleaseBuilds: true,
          buildArchs: ["armeabi-v7a", "arm64-v8a"],
          usesCleartextTraffic: PLAIN_HTTP_TEST_SERVER,
        },
      },
    ],
  ],
  experiments: { typedRoutes: true },
  extra: { eas: { projectId: EAS_PROJECT_ID } },
};

export default config;
