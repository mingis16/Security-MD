import { z } from "zod";
import { DEFAULT_APP_NAME, parseSentryDsn } from "@guardops/shared";

const DEV_ONLY_SECRET = /dev|change-me|example/i;

/** All API configuration comes from env vars (spec §16: secrets only via env). Validated once at boot. */
export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    APP_NAME: z.string().min(1).default(DEFAULT_APP_NAME),
    API_PORT: z.coerce.number().int().positive().default(4000),
    API_HOST: z.string().default("0.0.0.0"),
    /**
     * How many reverse proxies in front of the API may set X-Forwarded-For (Phase 10, D-110). The
     * client IP (rate limits, audit logs) is taken that many hops from the right, so a client can't
     * fake it. 1 = Caddy (infra/docker); 0 = the API faces the internet directly.
     */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    CORS_ORIGINS: z
      .string()
      .default("http://localhost:3000")
      .transform((s) =>
        s
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    /** Runtime role for tenant requests (RLS always applies). */
    DATABASE_URL: z.string().url(),
    /** Cross-tenant role for platform-console code only; every use is audit-logged (spec §7). */
    DATABASE_PLATFORM_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    /** Minimum guard-app version; older apps get APP_UPDATE_REQUIRED (spec §12.1). */
    MIN_GUARD_APP_VERSION: z.string().default("0.0.0"),

    // ── Auth ──────────────────────────────────────────────────────────────
    /** Signs 15-minute access tokens. 32+ random characters. */
    AUTH_JWT_SECRET: z.string().min(32),
    /** Encrypts MFA secrets and keys the sign-in lookup hashes. 32+ random characters; never rotate casually. */
    AUTH_DATA_KEY: z.string().min(32),
    /** Where the admin web app lives (links in emails point here). */
    ADMIN_WEB_URL: z.string().url().default("http://localhost:3000"),
    /** Send cookies only over HTTPS. Defaults to on in production. */
    COOKIE_SECURE: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    /** e.g. ".example.com" when the admin and API are on sibling sub-domains. */
    COOKIE_DOMAIN: z.string().optional(),

    // ── Email ─────────────────────────────────────────────────────────────
    MAIL_PROVIDER: z.enum(["console", "smtp"]).default("console"),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    SMTP_FROM: z.string().default("GuardOps <no-reply@guardops.local>"),
    /** SMTP sign-in (most email companies need it). Leave both empty for a server without sign-in. */
    SMTP_USER: z.string().optional(),
    /** Secret. */
    SMTP_PASSWORD: z.string().optional(),

    // ── Alert messages (Phase 7; the worker sends — the API only needs to know what is set up) ─────
    PUSH_PROVIDER: z.enum(["console", "expo"]).default("console"),
    WHATSAPP_PROVIDER: z.enum(["console", "cloud"]).default("console"),
    /** SMS company (D-079): the worker sends; Africa's Talking or Twilio, console = print only. */
    SMS_PROVIDER: z.enum(["console", "africastalking", "twilio"]).default("console"),
    /** Browser alerts: the public half of the VAPID pair (the worker holds the private half). */
    VAPID_PUBLIC_KEY: z.string().optional(),
    /** Meta app secret: checks the X-Hub-Signature-256 of WhatsApp delivery reports. SECRET. */
    WHATSAPP_APP_SECRET: z.string().optional(),
    /** Any random string; typed into Meta's webhook settings once. */
    WHATSAPP_VERIFY_TOKEN: z.string().optional(),

    // ── Object storage (S3-compatible: MinIO locally) ─────────────────────
    /**
     * s3 = MinIO/S3/R2; memory = in-process (tests and a bare local checkout); none = uploads switched off.
     * Default: s3 when S3_ENDPOINT is set; otherwise memory, or none in production.
     */
    STORAGE_PROVIDER: z.enum(["s3", "memory", "none"]).optional(),
    S3_ENDPOINT: z.string().url().optional(),
    S3_REGION: z.string().default("us-east-1"),
    S3_BUCKET: z.string().default("guardops-private"),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),

    /** bull = BullMQ on Redis (the worker runs jobs); memory = tests only. Defaults to memory when NODE_ENV=test. */
    QUEUE_PROVIDER: z.enum(["bull", "memory"]).optional(),

    // ── Address search for the site map ───────────────────────────────────
    /** nominatim = OpenStreetMap's search (fine for development; use a paid provider at scale). */
    GEOCODER: z.enum(["nominatim", "none"]).default("none"),
    NOMINATIM_URL: z.string().url().default("https://nominatim.openstreetmap.org"),

    // ── Phone integrity (Google Play Integrity, spec §9.3; DECISIONS D-040) ───
    /** none = STUB: checks are recorded as "could not check" and never enforced. */
    INTEGRITY_PROVIDER: z.enum(["google", "none"]).default("none"),
    /** The guard app's Android package name (must match the verdict). */
    GUARD_APP_PACKAGE: z.string().default("app.guardops.guard"),
    /** Optional: comma-separated SHA-256 signing-certificate digests (base64url, as in the verdict). */
    GUARD_APP_CERT_SHA256: z.string().default(""),
    /** Service-account key JSON for the Google Cloud project, base64-encoded. Secret. */
    GOOGLE_SERVICE_ACCOUNT_JSON_B64: z.string().optional(),

    /**
     * off = sign-in rate limits switched off, for the simulator / load tests on your own computer
     * (1,000 fake phones sign in from one address). Refused in production.
     */
    RATE_LIMITS: z.enum(["on", "off"]).default("on"),
    /**
     * The API reference pages at /docs (Swagger). Default: on, except in production where they are
     * off unless switched on (Phase 10 security review, D-114).
     */
    API_DOCS: z.enum(["on", "off"]).optional(),
    /** Error tracking (D-109): a Sentry (or GlitchTip) project DSN. Empty = errors only in the logs. */
    SENTRY_DSN: z.string().optional(),
    SENTRY_ENVIRONMENT: z.string().optional(),
  })
  .transform((env) => ({
    ...env,
    COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
    API_DOCS: env.API_DOCS ?? (env.NODE_ENV === "production" ? "off" : "on"),
    STORAGE_PROVIDER:
      env.STORAGE_PROVIDER ??
      (env.S3_ENDPOINT && env.NODE_ENV !== "test"
        ? "s3"
        : env.NODE_ENV === "production"
          ? "none"
          : "memory"),
    QUEUE_PROVIDER: env.QUEUE_PROVIDER ?? (env.NODE_ENV === "test" ? "memory" : "bull"),
  }))
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      for (const key of ["AUTH_JWT_SECRET", "AUTH_DATA_KEY"] as const) {
        if (DEV_ONLY_SECRET.test(env[key])) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "uses a development value; set a real secret",
          });
        }
      }
      if (env.AUTH_JWT_SECRET === env.AUTH_DATA_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["AUTH_DATA_KEY"],
          message: "must differ from AUTH_JWT_SECRET",
        });
      }
    }
    if (env.STORAGE_PROVIDER === "s3") {
      for (const key of ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "is required when STORAGE_PROVIDER=s3",
          });
        }
      }
    }
    if (env.INTEGRITY_PROVIDER === "google" && !env.GOOGLE_SERVICE_ACCOUNT_JSON_B64) {
      ctx.addIssue({
        code: "custom",
        path: ["GOOGLE_SERVICE_ACCOUNT_JSON_B64"],
        message: "is required when INTEGRITY_PROVIDER=google",
      });
    }
    if (env.NODE_ENV === "production" && env.RATE_LIMITS === "off") {
      ctx.addIssue({
        code: "custom",
        path: ["RATE_LIMITS"],
        message: "cannot be off in production",
      });
    }
    if (env.NODE_ENV === "production" && env.STORAGE_PROVIDER === "memory") {
      ctx.addIssue({
        code: "custom",
        path: ["STORAGE_PROVIDER"],
        message: "memory is for tests only",
      });
    }
    if (env.WHATSAPP_PROVIDER === "cloud" && !env.WHATSAPP_APP_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["WHATSAPP_APP_SECRET"],
        message: "is required when WHATSAPP_PROVIDER=cloud (delivery reports are signed)",
      });
    }
    if (env.SENTRY_DSN && !parseSentryDsn(env.SENTRY_DSN)) {
      ctx.addIssue({
        code: "custom",
        path: ["SENTRY_DSN"],
        message:
          "is not a DSN (copy it from the project's Client Keys page: https://<key>@<host>/<id>)",
      });
    }
    if (env.MAIL_PROVIDER === "smtp" && !env.SMTP_HOST) {
      ctx.addIssue({
        code: "custom",
        path: ["SMTP_HOST"],
        message: "is required when MAIL_PROVIDER=smtp",
      });
    }
  });
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${lines}\nSee .env.example.`);
  }
  return parsed.data;
}

export const ENV = Symbol("ENV");
