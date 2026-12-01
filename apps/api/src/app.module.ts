import { Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { LoggerModule } from "nestjs-pino";
import { loadEnv } from "./config/env";
import { ProblemFilter } from "./common/problem.filter";
import { HealthController } from "./health/health.controller";
import { InfraModule } from "./infra/infra.module";
import { DevController } from "./dev/dev.controller";

/**
 * Root module. Feature modules (auth, tenancy, users, sites, scheduling, attendance, verification,
 * patrols, tracking, alerts, notifications, payroll, reports, billing, platform) are added phase by
 * phase as a modular monolith (spec §4).
 */
@Module({
  imports: [
    LoggerModule.forRootAsync({
      useFactory: () => {
        const env = loadEnv();
        return {
          pinoHttp: {
            level: env.LOG_LEVEL,
            // Every log line carries request_id and tenant_id (spec §4 Observability).
            customProps: (req) => ({
              request_id: req.id,
              tenant_id: (req as { tenantId?: string }).tenantId ?? null,
            }),
            redact: {
              paths: ["req.headers.authorization", "req.headers.cookie", "*.pin", "*.password"],
              censor: "[redacted]",
            },
            autoLogging: { ignore: (req) => req.url === "/health" },
            ...(env.NODE_ENV === "development" && {
              transport: { target: "pino-pretty", options: { singleLine: true } },
            }),
          },
        };
      },
    }),
    InfraModule,
  ],
  controllers: [HealthController, DevController],
  providers: [{ provide: APP_FILTER, useClass: ProblemFilter }],
})
export class AppModule {}
