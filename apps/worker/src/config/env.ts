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
});
export type WorkerEnv = z.infer<typeof WorkerEnvSchema>;

export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const parsed = WorkerEnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid worker configuration:\n${lines}\nSee .env.example.`);
  }
  return parsed.data;
}
