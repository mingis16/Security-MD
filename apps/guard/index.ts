/**
 * App entry. The shift-tracking task must be defined before anything else runs: Android may start
 * the JS with no screen at all (the foreground service delivering locations) and only this file is
 * guaranteed to run then. Then the normal expo-router start.
 */
import "./src/lib/tracking-task";
import "expo-router/entry";
