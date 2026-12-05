import * as Application from "expo-application";
import Constants from "expo-constants";

/**
 * Where the API is. Set EXPO_PUBLIC_API_URL at build time (eas.json profiles); the default suits the
 * Android emulator talking to an API on the same computer.
 */
export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? "http://10.0.2.2:4000").replace(
  /\/$/,
  "",
);

/** Sent as x-app-version on every call so the server can force an update (spec §12.1). */
export const APP_VERSION =
  Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "0.0.0";

/**
 * Google Cloud project number for Play Integrity (D-040). STUB until the founder creates the project:
 * 0 means "let Google pick the app's linked project" (works once the app is in Play Console).
 */
export const GOOGLE_CLOUD_PROJECT_NUMBER = Number(
  process.env.EXPO_PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER ?? 0,
);

/** Where to get a newer app: Play Store, or the agency's direct APK link (spec §12.1 distribution). */
export const UPDATE_URL =
  process.env.EXPO_PUBLIC_UPDATE_URL ??
  "https://play.google.com/store/apps/details?id=app.guardops.guard";
