/**
 * Error tracking without an SDK (DECISIONS D-109): errors that the API or the worker log at level
 * "error" are sent to Sentry (or any Sentry-compatible service, e.g. GlitchTip) as one small HTTP
 * request — https://develop.sentry.dev/sdk/data-model/envelopes/
 *
 * What is sent: the error's type, message and stack, the service name, the request / company id
 * when known. Never request bodies, headers, cookies or personal details (spec §16).
 * Sending never throws and never blocks the caller; at most `perMinute` errors a minute leave, so
 * an outage cannot flood the account (or its bill).
 */

export interface SentryTarget {
  /** https://<host>/api/<project>/envelope/ */
  endpoint: string;
  publicKey: string;
  dsn: string;
}

/** Reads a DSN like https://<key>@o123.ingest.sentry.io/456 . Null when it isn't one. */
export function parseSentryDsn(dsn: string | undefined | null): SentryTarget | null {
  if (!dsn) return null;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  const project = url.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .pop();
  if (!url.username || !project || !/^https?:$/.test(url.protocol)) return null;
  const prefix = url.pathname.replace(/\/?[^/]*\/?$/, ""); // self-hosted under a path
  return {
    endpoint: `${url.protocol}//${url.host}${prefix}/api/${project}/envelope/`,
    publicKey: decodeURIComponent(url.username),
    dsn,
  };
}

export interface StackFrame {
  function?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

/** V8 stack text → Sentry frames, oldest call first (as Sentry expects). */
export function parseStack(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n").slice(1, 51)) {
    const m =
      /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line) ??
      /^\s*at (?:(.+?) \()?(.+?)\)?\s*$/.exec(line);
    if (!m) continue;
    const filename = m[2]!;
    frames.push({
      ...(m[1] && { function: m[1] }),
      filename,
      ...(m[3] && { lineno: Number(m[3]) }),
      ...(m[4] && { colno: Number(m[4]) }),
      in_app: !/node_modules|^node:|^internal\//.test(filename),
    });
  }
  return frames.reverse();
}

export interface ErrorContext {
  /** Short labels to search by: request_id, tenant_id, queue, route… (strings only). */
  tags?: Record<string, string | null | undefined>;
  /** The log message, when it says more than the error itself. */
  message?: string;
}

/** Turns anything thrown or logged into { type, value, stack }. */
export function describeError(err: unknown): { type: string; value: string; stack?: string } {
  if (err instanceof Error) {
    return {
      type: err.name || "Error",
      value: err.message.slice(0, 2000),
      ...(err.stack && { stack: err.stack }),
    };
  }
  if (err && typeof err === "object") {
    const o = err as { type?: unknown; name?: unknown; message?: unknown; stack?: unknown };
    return {
      type: String(o.type ?? o.name ?? "Error"),
      value: String(o.message ?? JSON.stringify(err)).slice(0, 2000),
      ...(typeof o.stack === "string" && { stack: o.stack }),
    };
  }
  return { type: "Error", value: String(err).slice(0, 2000) };
}

const uuid32 = () => crypto.randomUUID().replace(/-/g, "");

/** The 3-line envelope Sentry takes: header, item header, event. */
export function buildEnvelope(
  target: SentryTarget,
  err: unknown,
  ctx: ErrorContext,
  meta: { service: string; environment: string; release?: string; now?: Date },
): { eventId: string; body: string } {
  const eventId = uuid32();
  const now = meta.now ?? new Date();
  const e = describeError(err);
  const tags: Record<string, string> = { service: meta.service };
  for (const [k, v] of Object.entries(ctx.tags ?? {})) if (v) tags[k] = String(v).slice(0, 200);
  const event = {
    event_id: eventId,
    timestamp: now.toISOString(),
    platform: "node",
    level: "error",
    logger: meta.service,
    server_name: meta.service, // never the machine's host name
    environment: meta.environment,
    ...(meta.release && { release: meta.release }),
    tags,
    ...(ctx.message && ctx.message !== e.value && { message: { formatted: ctx.message } }),
    exception: {
      values: [
        {
          type: e.type,
          value: e.value,
          ...(e.stack && { stacktrace: { frames: parseStack(e.stack) } }),
        },
      ],
    },
  };
  const body = [
    JSON.stringify({ event_id: eventId, sent_at: now.toISOString(), dsn: target.dsn }),
    JSON.stringify({ type: "event" }),
    JSON.stringify(event),
  ].join("\n");
  return { eventId, body };
}

export interface ErrorReporter {
  /** True when a DSN is set. */
  readonly enabled: boolean;
  /** Sends in the background; never throws. Returns the event id, or null when not sent. */
  capture(err: unknown, ctx?: ErrorContext): string | null;
  /** Waits (up to `ms`) for errors still being sent — call before the process exits. */
  flush(ms?: number): Promise<void>;
}

export function createErrorReporter(opts: {
  dsn?: string | null;
  service: string;
  environment: string;
  release?: string;
  perMinute?: number;
  fetch?: typeof fetch;
  now?: () => number;
}): ErrorReporter {
  const target = parseSentryDsn(opts.dsn);
  const doFetch = opts.fetch ?? fetch;
  const clock = opts.now ?? Date.now;
  const perMinute = opts.perMinute ?? 30;
  const inFlight = new Set<Promise<void>>();
  let windowStart = 0;
  let inWindow = 0;

  return {
    enabled: !!target,
    capture(err, ctx = {}) {
      if (!target) return null;
      try {
        const t = clock();
        if (t - windowStart >= 60_000) {
          windowStart = t;
          inWindow = 0;
        }
        if (inWindow >= perMinute) return null;
        inWindow++;
        const { eventId, body } = buildEnvelope(target, err, ctx, {
          service: opts.service,
          environment: opts.environment,
          release: opts.release,
          now: new Date(t),
        });
        const p = doFetch(target.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-sentry-envelope",
            "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${target.publicKey}, sentry_client=guardops/1.0`,
          },
          body,
          signal: AbortSignal.timeout(5_000),
        })
          .then(() => undefined)
          .catch(() => undefined) // the error is in the logs anyway
          .finally(() => inFlight.delete(p));
        inFlight.add(p);
        return eventId;
      } catch {
        return null;
      }
    },
    async flush(ms = 2_000) {
      if (!inFlight.size) return;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((r) => setTimeout(r, ms).unref?.()),
      ]);
    },
  };
}

/**
 * A pino `hooks.logMethod`: every log line at level "error" or worse is also captured. pino-http's
 * own "request errored" line is skipped (the API's error filter already logged that error).
 */
export function pinoErrorHook(reporter: ErrorReporter, service: string) {
  return function logMethod(
    this: unknown,
    args: unknown[],
    method: (...a: unknown[]) => void,
    level: number,
  ) {
    if (reporter.enabled && level >= 50) {
      try {
        const [first, second] = args;
        const obj = first && typeof first === "object" && !(first instanceof Error) ? first : null;
        const msg = typeof first === "string" ? first : typeof second === "string" ? second : "";
        if (!/^request (errored|completed)/.test(msg)) {
          const o = (obj ?? {}) as Record<string, unknown>;
          const err =
            first instanceof Error ? first : (o.err ?? o.error ?? new Error(msg || "error"));
          const tag = (v: unknown) => (typeof v === "string" ? v : undefined);
          reporter.capture(typeof err === "string" ? new Error(err) : err, {
            message: msg || undefined,
            tags: {
              service,
              context: tag(o.context),
              request_id: tag(o.requestId) ?? tag(o.request_id),
              tenant_id: tag(o.tenantId) ?? tag(o.tenant_id),
            },
          });
        }
      } catch {
        // never let error reporting break logging
      }
    }
    method.apply(this, args);
  };
}
