import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { LoggerModule } from "nestjs-pino";
import { AuditController } from "./audit/audit.controller.js";
import { AuditService } from "./audit/audit.service.js";
import { AuthController } from "./auth/auth.controller.js";
import { AuthGuard } from "./auth/auth.guard.js";
import { AuthService } from "./auth/auth.service.js";
import { GuardAuthService } from "./auth/guard-auth.service.js";
import { RateLimitService } from "./auth/rate-limit.service.js";
import { SessionsService } from "./auth/sessions.service.js";
import { TokensService } from "./auth/tokens.service.js";
import { ProblemFilter } from "./common/problem.filter.js";
import { CompanyController } from "./company/company.controller.js";
import { CompanyService } from "./company/company.service.js";
import { ENV, type Env, loadEnv } from "./config/env.js";
import { DevController } from "./dev/dev.controller.js";
import { HealthController } from "./health/health.controller.js";
import { InfraModule } from "./infra/infra.module.js";
import { ConsoleMailer, Mailer, SmtpMailer } from "./mail/mailer.js";
import {
  PlatformAuthController,
  PlatformTenantsController,
} from "./platform/platform.controller.js";
import { PlatformAuthService } from "./platform/platform-auth.service.js";
import { PlatformDb } from "./platform/platform-db.service.js";
import { PlatformTenantsService } from "./platform/platform-tenants.service.js";
import { TenantDb } from "./tenancy/tenant-db.service.js";
import { InvitationsService } from "./users/invitations.service.js";
import {
  PublicInvitationsController,
  StaffActivationController,
  UsersController,
} from "./users/users.controller.js";
import { UsersService } from "./users/users.service.js";

/**
 * Root module — a modular monolith (spec §4). Phase 1 adds: auth (staff, guards, platform), tenancy,
 * company settings + onboarding wizard, users & invitations, the audit log and the platform console API.
 * Feature folders: auth/ tenancy/ company/ users/ audit/ platform/ mail/.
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
              paths: [
                "req.headers.authorization",
                "req.headers.cookie",
                'res.headers["set-cookie"]',
                "*.pin",
                "*.password",
                "*.code",
                "*.mfaToken",
                "*.refreshToken",
                "*.token",
              ],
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
  controllers: [
    HealthController,
    DevController,
    AuthController,
    CompanyController,
    UsersController,
    PublicInvitationsController,
    StaffActivationController,
    AuditController,
    PlatformAuthController,
    PlatformTenantsController,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ProblemFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
    {
      provide: Mailer,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.MAIL_PROVIDER === "smtp" ? new SmtpMailer(env) : new ConsoleMailer(),
    },
    TokensService,
    TenantDb,
    AuditService,
    RateLimitService,
    SessionsService,
    AuthService,
    GuardAuthService,
    CompanyService,
    InvitationsService,
    UsersService,
    PlatformDb,
    PlatformAuthService,
    PlatformTenantsService,
  ],
})
export class AppModule {}
