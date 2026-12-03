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
