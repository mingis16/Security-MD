import { z } from "zod";
import { DEFAULT_APP_NAME, parseSentryDsn } from "@guardops/shared";

export const WorkerEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_NAME: z.string().min(1).default(DEFAULT_APP_NAME),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  REDIS_URL: z.string().url(),
  DATABASE_URL: z.string().url(),
  /** Platform role connection for cross-tenant jobs (spec §7). Every use is audit-logged from Phase 1. */
  DATABASE_PLATFORM_URL: z.string().url(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(8),
  /** Private object storage (same bucket as the API). Selfie jobs are skipped when not set. */
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("guardops-private"),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // ── Phase 7: who gets told, and how (RUNBOOK "Alert messages") ──────────────────────────────────
  /** Links in messages point here (the admin website). */
  ADMIN_WEB_URL: z.string().url().default("http://localhost:3000"),
  /** console = print to the log (dev only — in production a console channel counts as "not set up"). */
  PUSH_PROVIDER: z.enum(["console", "expo"]).default("console"),
  /** Optional Expo access token (Expo → Access tokens) when "enhanced push security" is on. SECRET. */
  EXPO_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_PROVIDER: z.enum(["console", "cloud"]).default("console"),
  /** Meta WhatsApp Cloud API: permanent system-user token. SECRET. */
  WHATSAPP_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  /** Approved utility template with two body variables: {{1}} title, {{2}} message. */
  WHATSAPP_TEMPLATE: z.string().default("guardops_alert"),
  WHATSAPP_GRAPH_URL: z.string().url().default("https://graph.facebook.com/v21.0"),
  /** SMS company (D-079, Phase 10 adapters): Africa's Talking or Twilio; console = print only. */
  SMS_PROVIDER: z.enum(["console", "africastalking", "twilio"]).default("console"),
  /** Africa's Talking: app username, API key (SECRET), optional approved sender name. */
  AT_USERNAME: z.string().optional(),
  AT_API_KEY: z.string().optional(),
  AT_SENDER_ID: z.string().max(11).optional(),
  /** https://api.sandbox.africastalking.com with username "sandbox" for testing without credit. */
  AT_BASE_URL: z.string().url().default("https://api.africastalking.com"),
  /** Twilio: account id, auth token (SECRET), and the sender (+number, sender name or MG… service). */
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),
  TWILIO_BASE_URL: z.string().url().default("https://api.twilio.com"),
  MAIL_PROVIDER: z.enum(["console", "smtp"]).default("console"),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  SMTP_FROM: z.string().default("GuardOps <no-reply@guardops.local>"),
  /** SMTP sign-in (most email companies need it). Leave both empty for a server without sign-in. */
  SMTP_USER: z.string().optional(),
  /** Secret. */
  SMTP_PASSWORD: z.string().optional(),
  /** Browser alerts (Web Push). Make a pair with `npx web-push generate-vapid-keys`. Private key: SECRET. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default("mailto:alerts@guardops.local"),
  /** Error tracking (D-109): a Sentry (or GlitchTip) project DSN. Empty = errors only in the logs. */
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().optional(),
});
export type WorkerEnv = z.infer<typeof WorkerEnvSchema>;

export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const parsed = WorkerEnvSchema.superRefine((env, ctx) => {
    const need = (when: boolean, key: keyof typeof env, why: string) => {
      if (when && !env[key]) ctx.addIssue({ code: "custom", path: [key], message: why });
    };
    need(
      env.WHATSAPP_PROVIDER === "cloud",
      "WHATSAPP_TOKEN",
      "is required when WHATSAPP_PROVIDER=cloud",
    );
    need(
      env.WHATSAPP_PROVIDER === "cloud",
      "WHATSAPP_PHONE_NUMBER_ID",
      "is required when WHATSAPP_PROVIDER=cloud",
    );
    need(env.MAIL_PROVIDER === "smtp", "SMTP_HOST", "is required when MAIL_PROVIDER=smtp");
    for (const k of ["AT_USERNAME", "AT_API_KEY"] as const)
      need(
        env.SMS_PROVIDER === "africastalking",
        k,
        "is required when SMS_PROVIDER=africastalking",
      );
    for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM"] as const)
      need(env.SMS_PROVIDER === "twilio", k, "is required when SMS_PROVIDER=twilio");
    need(!!env.VAPID_PUBLIC_KEY, "VAPID_PRIVATE_KEY", "is required with VAPID_PUBLIC_KEY");
    if (env.SENTRY_DSN && !parseSentryDsn(env.SENTRY_DSN))
      ctx.addIssue({ code: "custom", path: ["SENTRY_DSN"], message: "is not a DSN" });
  }).safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid worker configuration:\n${lines}\nSee .env.example.`);
  }
  return parsed.data;
}

/** nodemailer options for the SMTP settings (port 465 = TLS from the start; others upgrade). */
export function smtpTransportOptions(env: {
  SMTP_HOST?: string;
  SMTP_PORT: number;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
}) {
  return {
    host: env.SMTP_HOST!,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    ...(env.SMTP_USER && { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD ?? "" } }),
  };
}
