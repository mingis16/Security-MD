import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { LoggerModule } from "nestjs-pino";
import { pinoErrorHook } from "@guardops/shared";
import {
  AlertsController,
  MyNotificationsController,
  WhatsAppWebhookController,
} from "./alerts/alerts.controller.js";
import { AlertsService } from "./alerts/alerts.service.js";
import { NotificationsService } from "./alerts/notifications.service.js";
import { WhatsAppWebhookService } from "./alerts/whatsapp-webhook.service.js";
import { AppVersionGuard } from "./attendance/app-version.guard.js";
import {
  AppConfigController,
  AttendanceAdminController,
  MeAttendanceController,
} from "./attendance/attendance.controller.js";
import { AttendanceService } from "./attendance/attendance.service.js";
import { CorrectionsService } from "./attendance/corrections.service.js";
import { PatrolsAdminService } from "./patrols/patrols-admin.service.js";
import { PatrolsController } from "./patrols/patrols.controller.js";
import { PatrolsService } from "./patrols/patrols.service.js";
import {
  GoogleIntegrityVerifier,
  IntegrityVerifier,
  NoIntegrityVerifier,
} from "./attendance/integrity.js";
import { IntegrityService } from "./attendance/integrity.service.js";
import { ReviewService } from "./attendance/review.service.js";
import { errorReporter } from "./telemetry.js";
import { AuditController } from "./audit/audit.controller.js";
import { AuditService } from "./audit/audit.service.js";
import { AuthController } from "./auth/auth.controller.js";
import { AuthGuard } from "./auth/auth.guard.js";
import {
  BillingController,
  PlatformBillingController,
  SupportViewController,
} from "./billing/billing.controller.js";
import {
  BillingMailer,
  BillingProvider,
  ManualBillingProvider,
} from "./billing/billing-provider.js";
import { BillingService } from "./billing/billing.service.js";
import { ImpersonationService } from "./billing/impersonation.service.js";
import { PlatformBillingService } from "./billing/platform-billing.service.js";
import { PlatformHealthService } from "./billing/platform-health.service.js";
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
import { Geocoder, NoGeocoder, NominatimGeocoder } from "./geo/geocoder.js";
import { PushNotifier, QueuedPushNotifier } from "./notify/push.js";
import { BullJobQueue, JobQueue, MemoryJobQueue } from "./queue/job-queue.js";
import {
  AssignmentsController,
  MyShiftsController,
  RosterTemplatesController,
  ScheduleController,
  ShiftsController,
} from "./schedule/schedule.controller.js";
import { ScheduleService } from "./schedule/schedule.service.js";
import { MyPayController, PayController } from "./pay/pay.controller.js";
import { PayService } from "./pay/pay.service.js";
import { PortalController } from "./portal/portal.controller.js";
import { PortalService } from "./portal/portal.service.js";
import { ReportEmailsService } from "./portal/report-emails.service.js";
import { ReportsController } from "./reports/reports.controller.js";
import { ReportsService } from "./reports/reports.service.js";
import {
  CheckpointsController,
  ClientsController,
  GeoController,
  PostsController,
  SitesController,
} from "./sites/sites.controller.js";
import { SitesService } from "./sites/sites.service.js";
import { ImportsService } from "./staff/imports.service.js";
import { StaffController, UserScopesController } from "./staff/staff.controller.js";
import { PrivacyService } from "./staff/privacy.service.js";
import { StaffService } from "./staff/staff.service.js";
import { MemoryStorage, NoStorage, S3Storage, Storage } from "./storage/storage.js";
import { SiteScope } from "./tenancy/site-scope.service.js";
import { LiveHub } from "./tracking/live-hub.js";
import { liveRedisProvider } from "./tracking/live-redis.js";
import { LiveService } from "./tracking/live.service.js";
import { LiveController, MeTrackingController } from "./tracking/tracking.controller.js";
import { TrackingService } from "./tracking/tracking.service.js";

/**
 * Root module — a modular monolith (spec §4). Phase 1 adds: auth (staff, guards, platform), tenancy,
 * company settings + onboarding wizard, users & invitations, the audit log and the platform console API.
 * Phase 2 adds clients, sites, posts, checkpoints (sites/), staff, pay and imports (staff/) and the
 * roster (schedule/), plus file storage, the job queue, address search and push (STUB until Phase 7).
 * Phase 3 adds attendance/: clock in/out + SOS from the guard app, time anchors, selfies, force update.
 * Phase 5 adds patrols/. Phase 6 adds tracking/: location batches, the live map WebSocket, Today.
 * Phase 7 adds alerts/: the Alerts page, people's alert settings, browser alerts, the WhatsApp webhook;
 * pushes go to the worker's notify queue.
 * Feature folders: auth/ tenancy/ company/ users/ audit/ platform/ mail/ sites/ staff/ schedule/.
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
            // Errors logged anywhere in the API also go to Sentry when SENTRY_DSN is set (D-109).
            hooks: { logMethod: pinoErrorHook(errorReporter, "api") },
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
    ClientsController,
    SitesController,
    PostsController,
    CheckpointsController,
    GeoController,
    StaffController,
    UserScopesController,
    RosterTemplatesController,
    ScheduleController,
    ShiftsController,
    AssignmentsController,
    MyShiftsController,
    MeAttendanceController,
    AttendanceAdminController,
    PatrolsController,
    MeTrackingController,
    LiveController,
    AppConfigController,
    AlertsController,
    MyNotificationsController,
    WhatsAppWebhookController,
    PayController,
    MyPayController,
    ReportsController,
    PortalController,
    BillingController,
    SupportViewController,
    PlatformBillingController,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ProblemFilter },
    // Order matters: an outdated guard app is told to update before anything else.
    { provide: APP_GUARD, useClass: AppVersionGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    {
      provide: Mailer,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.MAIL_PROVIDER === "smtp" ? new SmtpMailer(env) : new ConsoleMailer(),
    },
    {
      provide: Storage,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.STORAGE_PROVIDER === "s3"
          ? new S3Storage(env)
          : env.STORAGE_PROVIDER === "none"
            ? new NoStorage()
            : new MemoryStorage(),
    },
    {
      provide: Geocoder,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.GEOCODER === "nominatim" ? new NominatimGeocoder(env) : new NoGeocoder(),
    },
    {
      provide: PushNotifier,
      inject: [JobQueue],
      useFactory: (queue: JobQueue) => new QueuedPushNotifier(queue),
    },
    {
      provide: IntegrityVerifier,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.INTEGRITY_PROVIDER === "google"
          ? new GoogleIntegrityVerifier(env)
          : new NoIntegrityVerifier(),
    },
    {
      provide: JobQueue,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.QUEUE_PROVIDER === "bull" ? new BullJobQueue(env.REDIS_URL) : new MemoryJobQueue(),
    },
    TokensService,
    TenantDb,
    AuditService,
    RateLimitService,
    SessionsService,
    AuthService,
    GuardAuthService,
    CompanyService,
    PayService,
    ReportsService,
    PortalService,
    ReportEmailsService,
    InvitationsService,
    UsersService,
    PlatformDb,
    PlatformAuthService,
    PlatformTenantsService,
    { provide: BillingProvider, useClass: ManualBillingProvider },
    BillingMailer,
    BillingService,
    PlatformBillingService,
    ImpersonationService,
    PlatformHealthService,
    SiteScope,
    SitesService,
    StaffService,
    PrivacyService,
    ImportsService,
    ScheduleService,
    liveRedisProvider,
    LiveHub,
    TrackingService,
    LiveService,
    AttendanceService,
    CorrectionsService,
    PatrolsService,
    PatrolsAdminService,
    ReviewService,
    IntegrityService,
    AlertsService,
    NotificationsService,
    WhatsAppWebhookService,
  ],
})
export class AppModule {}
