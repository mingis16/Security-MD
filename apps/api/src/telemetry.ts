/**
 * OpenTelemetry / Sentry hook point (spec §4 Observability).
 * Phase 0 only reserves the import position (it must load before Nest). The exporters are wired in
 * Phase 10, when there's a collector to send to — listed as a known gap in docs/PROGRESS.md.
 */
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.SENTRY_DSN) {
  console.warn(
    "[STUB] telemetry: OTEL/Sentry env vars are set but exporters are not wired yet (Phase 10).",
  );
}

export {};
