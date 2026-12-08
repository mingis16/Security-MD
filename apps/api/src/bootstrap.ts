import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { Logger } from "nestjs-pino";
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { Readable } from "node:stream";
import { AppModule } from "./app.module.js";
import { countResponse } from "./billing/platform-health.service.js";
import { REDIS } from "./infra/infra.module.js";
import { loadEnv } from "./config/env.js";

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

const WEBHOOK_BODY_LIMIT = 1_048_576;

/** Builds the Nest app (shared by main.ts and the e2e tests). */

export async function createApp(
  opts: { bufferLogs?: boolean } = {},
): Promise<NestFastifyApplication> {
  const env = loadEnv();
  const adapter = new FastifyAdapter({
    // Respect an incoming X-Request-Id (from a load balancer) if it looks sane; otherwise make one.
    genReqId: (req: { headers: Record<string, string | string[] | undefined> }) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    },
    requestIdHeader: false,
    // Only the configured number of proxies is trusted for X-Forwarded-For (D-110).
    // hop 0 is the proxy next to the API; trusting hops < N is Fastify's "number of hops" rule.
    trustProxy: (_address: string, hop: number) => hop < env.TRUST_PROXY_HOPS,
    bodyLimit: 1_048_576,
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    bufferLogs: opts.bufferLogs ?? true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();

  await app.register(helmet, { contentSecurityPolicy: false }); // API serves JSON only.
  await app.register(cookie);
  app.enableCors({
    origin: env.CORS_ORIGINS,
    credentials: true,
    allowedHeaders: [
      "content-type",
      "authorization",
      "x-csrf-token",
      "x-request-id",
      "x-file-name",
      "x-app-version",
    ],
    exposedHeaders: ["x-request-id", "content-disposition"],
  });

  const fastify = app.getHttpAdapter().getInstance();
  // File uploads arrive as the raw body: staff spreadsheets (≤ 5 MB) and logos (≤ 1 MB, checked in
  // the company service). The file name travels in the x-file-name header.
  fastify.addContentTypeParser(
    [
      "text/csv",
      "application/csv",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/octet-stream",
      "image/png",
      "image/jpeg",
      "image/webp",
    ],
    { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 },
    (_req, body, done) => done(null, body),
  );
  // Webhooks (WhatsApp delivery reports) are signed over the exact bytes sent: keep a copy of the raw
  // body for those routes only. Everything else uses the normal JSON parser untouched.
  fastify.addHook("preParsing", async (req, _reply, payload) => {
    if (!req.url.startsWith("/v1/webhooks/")) return payload;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of payload as AsyncIterable<Buffer | string>) {
      const b = typeof c === "string" ? Buffer.from(c) : c;
      size += b.length;
      if (size > WEBHOOK_BODY_LIMIT)
        throw Object.assign(new Error("Body too large"), { statusCode: 413 });
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks);
    (req as { rawBody?: Buffer }).rawBody = raw;
    const copy = Readable.from([raw]) as Readable & { receivedEncodedLength?: number };
    copy.receivedEncodedLength = raw.length;
    return copy;
  });
  fastify.addHook("onSend", async (req, reply) => {
    void reply.header("x-request-id", req.id);
  });
  // Phase 9 platform health: requests and 5xx per minute (Redis counters, fire-and-forget).
  const redis = app.get<Redis>(REDIS);
  fastify.addHook("onResponse", (_req, reply, done) => {
    countResponse(redis, reply.statusCode);
    done();
  });

  if (env.API_DOCS === "off") return app; // production default (D-114)
  const doc = new DocumentBuilder()
    .setTitle(`${env.APP_NAME} API`)
    .setVersion("v1")
    .addBearerAuth()
    .addCookieAuth("go_at")
    .build();
  SwaggerModule.setup("docs", app, () => SwaggerModule.createDocument(app, doc), {
    jsonDocumentUrl: "docs/openapi.json",
  });

  return app;
}
