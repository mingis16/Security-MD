/**
 * Error tracking (spec §4 Observability, DECISIONS D-109). Loaded before Nest so start-up errors are
 * caught too. With SENTRY_DSN set, every error the API logs is also sent to Sentry (see
 * packages/shared/src/error-report.ts); without it, errors stay in the JSON logs only.
 * Traces (OpenTelemetry) are not built: a STUB until there are several servers.
 */
import { createErrorReporter } from "@guardops/shared";

export const errorReporter = createErrorReporter({
  dsn: process.env.SENTRY_DSN,
  service: "api",
  environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development",
  release: process.env.APP_RELEASE || undefined,
});

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  console.warn(
    "[STUB] telemetry: OTEL_EXPORTER_OTLP_ENDPOINT is set but tracing is not built (D-109).",
  );
}
