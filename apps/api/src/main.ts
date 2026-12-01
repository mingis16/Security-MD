import "reflect-metadata";
import "./telemetry";
import { createApp } from "./bootstrap";
import { loadEnv } from "./config/env";

async function main() {
  const env = loadEnv();
  const app = await createApp();
  await app.listen({ port: env.API_PORT, host: env.API_HOST });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
