import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { LoggerModule } from "nestjs-pino";
import { JOB_QUEUES, pinoErrorHook } from "@guardops/shared";
import {
  AlertsProcessor,
  alertsRuntimeProvider,
  AlertsScheduler,
  NotifyProcessor,
} from "./alerts/alerts.processor.js";
import { SELFIE_PURGE_QUEUE } from "./attendance/selfie.processor.js";
import { BillingProcessor, BillingScheduler } from "./billing/billing.processor.js";
import { loadWorkerEnv } from "./config/env.js";
import { Databases } from "./db/databases.js";
import { RosterProcessor, RosterScheduler } from "./schedule/roster.processor.js";
import {
  ObjectStoreProvider,
  SelfiePurgeProcessor,
  SelfieScheduler,
  SelfieStampProcessor,
} from "./attendance/selfie.processor.js";
import { PatrolProcessor, PatrolScheduler } from "./patrols/patrol.processor.js";
import { PayProcessor, PayScheduler } from "./pay/pay.processor.js";
import { StaffImportProcessor } from "./staff/import.processor.js";
import { QUEUES } from "./queues.js";
import { errorReporter } from "./telemetry.js";
import { HeartbeatProcessor } from "./system/heartbeat.processor.js";
import { SystemScheduler } from "./system/system.scheduler.js";
import {
  livePipelineProvider,
  PingIngestService,
  TrackingProcessor,
  TrackingScheduler,
} from "./tracking/tracking.processor.js";

const env = () => loadWorkerEnv();

/**
 * Worker root module. Phase 2: staff imports and the nightly roster top-up. Phase 3: selfie stamping
 * and the nightly selfie clean-up. Phase 5: the missed-patrol detector (Redis sorted set), patrol
 * photos and the patrol media clean-up. Phase 6: location ingestion (Redis Stream consumer group),
 * live map pushes (Socket.IO Redis emitter) and the presence sweep. Phase 7: the alert scheduler
 * (late / absent / wellness, escalation ladders) and message sending (push, browser, WhatsApp, SMS,
 * email). Phase 8: pay running totals (outbox drain, corrections) and the morning client report PDFs.
 * Phase 9: the usage meter, monthly draft invoices and the late-payment steps with their emails.
 */
@Module({
  imports: [
    LoggerModule.forRootAsync({
      useFactory: () => ({
        pinoHttp: {
          level: env().LOG_LEVEL,
          // Errors logged anywhere in the worker also go to Sentry when SENTRY_DSN is set (D-109).
          hooks: { logMethod: pinoErrorHook(errorReporter, "worker") },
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
      { name: JOB_QUEUES.selfies },
      { name: SELFIE_PURGE_QUEUE },
      { name: JOB_QUEUES.patrols },
      { name: JOB_QUEUES.tracking },
      { name: JOB_QUEUES.alerts },
      { name: JOB_QUEUES.notify },
      { name: JOB_QUEUES.pay },
      { name: JOB_QUEUES.billing },
    ),
  ],
  providers: [
    Databases,
    HeartbeatProcessor,
    SystemScheduler,
    StaffImportProcessor,
    RosterProcessor,
    RosterScheduler,
    ObjectStoreProvider,
    SelfieStampProcessor,
    SelfiePurgeProcessor,
    SelfieScheduler,
    PatrolProcessor,
    PatrolScheduler,
    livePipelineProvider,
    PingIngestService,
    TrackingProcessor,
    TrackingScheduler,
    alertsRuntimeProvider,
    AlertsProcessor,
    NotifyProcessor,
    AlertsScheduler,
    PayProcessor,
    PayScheduler,
    BillingProcessor,
    BillingScheduler,
  ],
})
export class WorkerModule {}
