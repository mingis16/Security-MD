import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { Logger } from "nestjs-pino";
import { randomUUID } from "node:crypto";
import { AppModule } from "./app.module.js";
import { loadEnv } from "./config/env.js";

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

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
    trustProxy: true,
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
    allowedHeaders: ["content-type", "authorization", "x-csrf-token", "x-request-id"],
    exposedHeaders: ["x-request-id"],
  });

  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook("onSend", async (req, reply) => {
    void reply.header("x-request-id", req.id);
  });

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
