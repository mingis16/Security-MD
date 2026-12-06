import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  AlertListQuery,
  MyNotificationsRequest,
  PushTokenRequest,
  ReplaceRequest,
  ResolveAlertRequest,
  WebPushSubscription,
} from "@guardops/shared";
import { z } from "zod";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Public,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { Id } from "../common/validation.js";
import { AlertsService } from "./alerts.service.js";
import { NotificationsService } from "./notifications.service.js";
import { WhatsAppWebhookService } from "./whatsapp-webhook.service.js";

/** The Alerts page (spec §14). Seeing: live.view. Acting: alerts.manage. Replacing: schedule.write. */
@ApiTags("alerts")
@ForKind("tenant")
@Controller("v1/alerts")
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  @Requires("live.view")
  list(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.alerts.list(p, AlertListQuery.parse(q));
  }

  @Get("counts")
  @Requires("live.view")
  counts(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.alerts.counts(p);
  }

  @Get("usage")
  @Requires("company.read")
  usage(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.alerts.usage(p);
  }

  @Get(":id")
  @Requires("live.view")
  detail(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.alerts.detail(p, Id.parse(id));
  }

  @Post(":id/acknowledge")
  @HttpCode(200)
  @Requires("alerts.manage")
  acknowledge(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.alerts.acknowledge(p, Id.parse(id), ctx);
  }

  @Post(":id/resolve")
  @HttpCode(200)
  @Requires("alerts.manage")
  resolve(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.alerts.resolve(p, Id.parse(id), ResolveAlertRequest.parse(body ?? {}).note, ctx);
  }

  @Get(":id/replacements")
  @Requires("alerts.manage", "schedule.write")
  replacements(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.alerts.replacements(p, Id.parse(id));
  }

  @Post(":id/replace")
  @HttpCode(200)
  @Requires("alerts.manage", "schedule.write")
  replace(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.alerts.replace(p, Id.parse(id), ReplaceRequest.parse(body).guardId, ctx);
  }
}

const Unsubscribe = z.object({ endpoint: z.url().max(1000) });

/** Each person's own alert settings: phone, WhatsApp consent, channel order, browser alerts. */
@ApiTags("alerts")
@ForKind("tenant")
@Controller("v1/me")
export class MyNotificationsController {
  constructor(private readonly n: NotificationsService) {}

  @Get("notifications")
  get(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.n.get(p);
  }

  @Put("notifications")
  update(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.n.update(p, MyNotificationsRequest.parse(body), ctx);
  }

  @Post("notifications/test")
  @HttpCode(202)
  test(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.n.test(p);
  }

  @Post("notifications/web-push")
  @HttpCode(200)
  subscribe(
    @CurrentPrincipal() p: Principal,
    @Body() body: unknown,
    @Headers("user-agent") ua: string | undefined,
  ) {
    assertTenant(p);
    return this.n.subscribe(p, WebPushSubscription.parse(body), ua);
  }

  @Delete("notifications/web-push")
  unsubscribe(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.n.unsubscribe(p, Unsubscribe.parse(body).endpoint);
  }

  /** Guard app: where to send its pushes (Expo push token of this install). */
  @Post("push-token")
  @HttpCode(200)
  pushToken(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.n.pushToken(p, PushTokenRequest.parse(body).token);
  }
}

/** Meta calls these (no login): GET once to verify, POST for every delivery report (signed). */
@ApiTags("webhooks")
@Public()
@Controller("v1/webhooks/whatsapp")
export class WhatsAppWebhookController {
  constructor(private readonly wa: WhatsAppWebhookService) {}

  @Get()
  @Header("content-type", "text/plain")
  verify(@Query() q: Record<string, unknown>) {
    return this.wa.verify(q["hub.mode"], q["hub.verify_token"], q["hub.challenge"]);
  }

  @Post()
  @HttpCode(200)
  receive(
    @Req() req: { rawBody?: Buffer },
    @Headers("x-hub-signature-256") signature: string | undefined,
  ) {
    return this.wa.receive(req.rawBody, signature);
  }
}
