import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { LoggerModule } from "nestjs-pino";
import { JOB_QUEUES } from "@guardops/shared";
import { loadWorkerEnv } from "./config/env.js";
import { Databases } from "./db/databases.js";
import { RosterProcessor, RosterScheduler } from "./schedule/roster.processor.js";
import { StaffImportProcessor } from "./staff/import.processor.js";
import { QUEUES } from "./queues.js";
import { HeartbeatProcessor } from "./system/heartbeat.processor.js";
import { SystemScheduler } from "./system/system.scheduler.js";

const env = () => loadWorkerEnv();

/**
 * Worker root module. Phase 2: staff imports and the nightly roster top-up. Later phases add: outbox relay, location ingestion (Redis Streams),
 * missed-patrol detector (sorted set), escalation scheduler, PDFs, payroll (spec §4, §10.5, §14, §15).
 */
@Module({
  imports: [
    LoggerModule.forRootAsync({
      useFactory: () => ({
        pinoHttp: {
          level: env().LOG_LEVEL,
          ...(env().NODE_ENV === "development" && {
            transport: { target: "pino-pretty", options: { singleLine: true } },
          }),
        },
      }),
    }),
    BullModule.forRootAsync({
      useFactory: () => {
        const url = new URL(env().REDIS_URL);
        return {
          connection: {
            host: url.hostname,
            port: Number(url.port || 6379),
            ...(url.password && { password: decodeURIComponent(url.password) }),
            ...(url.username && { username: decodeURIComponent(url.username) }),
            maxRetriesPerRequest: null,
          },
          // Every Redis key is namespaced (spec §7). Tenant ids go inside job names/payloads.
          prefix: "guardops",
        };
      },
    }),
    BullModule.registerQueue(
      { name: QUEUES.system },
      { name: JOB_QUEUES.imports },
      { name: JOB_QUEUES.roster },
    ),
  ],
  providers: [
    Databases,
    HeartbeatProcessor,
    SystemScheduler,
    StaffImportProcessor,
    RosterProcessor,
    RosterScheduler,
  ],
})
export class WorkerModule {}
