import { z } from "zod";
import { DEFAULT_APP_NAME } from "@guardops/shared";

/** All API configuration comes from env vars (spec §16: secrets only via env). Validated once at boot. */
export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_NAME: z.string().min(1).default(DEFAULT_APP_NAME),
  API_PORT: z.coerce.number().int().positive().default(4000),
  API_HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((s) => s.split(",").map((o) => o.trim()).filter(Boolean)),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  /** Minimum guard-app version; older apps get APP_UPDATE_REQUIRED (spec §12.1). */
  MIN_GUARD_APP_VERSION: z.string().default("0.0.0"),
});
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${lines}\nSee .env.example.`);
  }
  return parsed.data;
}

export const ENV = Symbol("ENV");
