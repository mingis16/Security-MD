import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { createAdapter } from "@socket.io/redis-adapter";
import {
  can,
  COOKIE_ACCESS,
  LIVE_EVENTS,
  type LiveAlertsChanged,
  LIVE_SOCKET_KEY,
  type LiveDelta,
  liveRooms,
} from "@guardops/shared";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";
import { TokensService } from "../auth/tokens.service.js";
import type { TenantPrincipal } from "../auth/principal.js";
import { ENV, type Env } from "../config/env.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { LIVE_REDIS } from "./live-redis.js";

/** Reads one cookie from a raw Cookie header. */
function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** Seconds-since-1970 expiry of an already verified JWT. */
function expiresAt(token: string): number | null {
  try {
    const body = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof body.exp === "number" ? body.exp : null;
  } catch {
    return null;
  }
}

/**
 * The live map's WebSocket (spec §4, §15): Socket.IO, WebSocket transport only (no sticky sessions),
 * Redis adapter so the worker and every API replica can publish to the same rooms.
 *
 * Who may connect: a signed-in agency person with `live.view`, from an allowed web origin (the Origin
 * check stops other websites using the browser's cookie). They join their company's room, or — for
 * supervisors — only their sites' rooms. The connection is closed when the access token expires; the
 * browser refreshes it and reconnects.
 */
@Injectable()
export class LiveHub implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("LiveHub");
  private io: Server | null = null;
  private sub: Redis | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LIVE_REDIS) private readonly redis: Redis,
    private readonly adapterHost: HttpAdapterHost,
    private readonly tokens: TokensService,
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
  ) {}

  onApplicationBootstrap(): void {
    const server = this.adapterHost.httpAdapter.getHttpServer() as HttpServer;
    this.sub = this.redis.duplicate();
    const io = new Server(server, {
      transports: ["websocket"],
      serveClient: false,
      cors: { origin: this.env.CORS_ORIGINS, credentials: true },
      allowRequest: (req: IncomingMessage, done) => {
        const origin = req.headers.origin;
        // Browsers always send Origin on WebSocket upgrades; tools without one are allowed in tests only.
        const ok = origin
          ? this.env.CORS_ORIGINS.includes(origin)
          : this.env.NODE_ENV !== "production";
        done(null, ok);
      },
    });
    // The Redis adapter (pushes from the worker and other API processes) is plugged in once the
    // subscriber connection is ready, so it never queues commands on a connection that isn't up
    // (they would fail unhandled at shutdown). Until then sockets use the in-process adapter.
    const sub = this.sub;
    let warned = false;
    sub.once("ready", () => {
      io.adapter(createAdapter(this.redis, sub, { key: LIVE_SOCKET_KEY }));
    });
    sub.on("ready", () => (warned = false));
    sub.on("error", (err: Error) => {
      if (!warned) this.logger.warn(`live map Redis connection: ${err.message} (retrying)`);
      warned = true;
    });
    sub.connect().catch(() => undefined); // keeps retrying; "ready" fires when it gets through
    io.use((socket, next) => {
      this.admit(socket)
        .then(() => next())
        .catch((err: Error) => next(err));
    });
    this.io = io;
  }

  private async admit(socket: Socket): Promise<void> {
    const token = cookieValue(socket.handshake.headers.cookie, COOKIE_ACCESS);
    const p = token ? this.tokens.verifyAccess(token) : null;
    if (!p || p.kind !== "tenant" || !p.tenantId) throw new Error("UNAUTHENTICATED");
    if (!can(p.role, "live.view")) throw new Error("FORBIDDEN");
    const status = await this.tenantDb.status(p.tenantId);
    if (status === null || status === "archived") throw new Error("UNAUTHENTICATED");
    const principal = p as TenantPrincipal;
    const ids = await this.tenantDb.run(p.tenantId, (tx) => this.scope.siteIds(tx, principal));
    const rooms =
      ids === null
        ? [liveRooms.tenant(p.tenantId)]
        : ids.map((s) => liveRooms.site(p.tenantId!, s));
    await socket.join(rooms);
    const exp = expiresAt(token!);
    if (exp) {
      const ms = exp * 1000 - Date.now();
      const timer = setTimeout(() => socket.disconnect(true), Math.max(0, ms));
      socket.on("disconnect", () => clearTimeout(timer));
    }
    socket.data = { tenantId: p.tenantId, userId: p.userId };
  }

  /** Pushes changes to everyone watching the company, and to each site's supervisors. */
  emitDeltas(tenantId: string, deltas: LiveDelta[]): void {
    if (!this.io || !deltas.length) return;
    const bySite = new Map<string, LiveDelta[]>();
    for (const d of deltas) bySite.set(d.siteId, [...(bySite.get(d.siteId) ?? []), d]);
    for (const [siteId, list] of bySite) {
      this.io
        .to(liveRooms.tenant(tenantId))
        .to(liveRooms.site(tenantId, siteId))
        .emit(LIVE_EVENTS.guards, list);
    }
  }

  /** Phase 7: an alert changed (acknowledged, resolved, replaced) — open Alerts pages refresh. */
  emitAlerts(tenantId: string, alertId: string, siteId: string | null, emergency = false): void {
    if (!this.io) return;
    const data: LiveAlertsChanged = {
      alertIds: [alertId],
      emergency,
      at: new Date().toISOString(),
    };
    let to = this.io.to(liveRooms.tenant(tenantId));
    if (siteId) to = to.to(liveRooms.site(tenantId, siteId));
    to.emit(LIVE_EVENTS.alerts, data);
  }

  onApplicationShutdown(): void {
    // Not io.close(): that would also close the HTTP server, which Nest closes itself.
    // `local`: only this process's sockets. The plain call broadcasts through Redis, which would
    // start a publish on a connection we are about to close (an unhandled rejection).
    this.io?.local.disconnectSockets(true);
    this.io?.engine?.close();
    this.sub?.disconnect();
    this.redis.disconnect();
    this.logger.log("live hub closed");
  }
}
