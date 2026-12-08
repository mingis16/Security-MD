import "reflect-metadata";
import { errorReporter } from "./telemetry.js";
import { createApp } from "./bootstrap.js";
import { loadEnv } from "./config/env.js";

async function main() {
  const env = loadEnv();
  const app = await createApp();
  await app.listen({ port: env.API_PORT, host: env.API_HOST });
}

main().catch(async (err: unknown) => {
  console.error(err);
  errorReporter.capture(err, { message: "API failed to start" });
  await errorReporter.flush();
  process.exit(1);
});
