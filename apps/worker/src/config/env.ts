import { z } from "zod";
import { DEFAULT_APP_NAME } from "@guardops/shared";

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
  /** STUB: no SMS company chosen yet (founder to-do) — only the console provider exists. */
  SMS_PROVIDER: z.enum(["console"]).default("console"),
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
    need(!!env.VAPID_PUBLIC_KEY, "VAPID_PRIVATE_KEY", "is required with VAPID_PUBLIC_KEY");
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
