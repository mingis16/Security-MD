import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { Logger } from "nestjs-pino";
import { loadWorkerEnv } from "./config/env.js";
import { WorkerModule } from "./worker.module.js";

async function main() {
  loadWorkerEnv(); // fail fast with a readable message
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  // Graceful shutdown: BullMQ workers finish their current job on SIGTERM/SIGINT.
  app.enableShutdownHooks();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
