/**
 * Error tracking for the worker (DECISIONS D-109): with SENTRY_DSN set, every error the worker logs
 * (failed jobs, failed companies in a nightly run, message companies refusing…) is also sent to
 * Sentry. Without it, errors stay in the JSON logs only.
 */
import { createErrorReporter } from "@guardops/shared";

export const errorReporter = createErrorReporter({
  dsn: process.env.SENTRY_DSN,
  service: "worker",
  environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development",
  release: process.env.APP_RELEASE || undefined,
});
