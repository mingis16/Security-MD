import { Logger } from "@nestjs/common";
import { AwsClient } from "aws4fetch";
import { AppProblem } from "../common/problem.filter.js";
import type { Env } from "../config/env.js";

/**
 * Private object storage (spec §16: private buckets, short-lived presigned URLs). Every key starts with
 * `tenants/{tenantId}/` (spec §7 namespacing) — use `tenantKey()`.
 */
export abstract class Storage {
  abstract put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  abstract delete(key: string): Promise<void>;
  /** A link that works for `seconds` (default 10 minutes), for showing a logo or downloading a file. */
  abstract signedUrl(key: string, seconds?: number): Promise<string>;
}

export function tenantKey(tenantId: string, ...parts: string[]): string {
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw new Error("tenantKey: bad tenant id");
  for (const p of parts) {
    if (!/^[\w.-]+$/.test(p)) throw new Error("tenantKey: unsafe path part");
  }
  return ["tenants", tenantId, ...parts].join("/");
}

/** MinIO locally, S3 / Cloudflare R2 in production — any S3-compatible service. */
export class S3Storage extends Storage {
  private readonly client: AwsClient;
  private readonly base: string;

  constructor(env: Env) {
    super();
    this.client = new AwsClient({
      accessKeyId: env.S3_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      region: env.S3_REGION,
      service: "s3",
    });
    const endpoint = env.S3_ENDPOINT!.replace(/\/$/, "");
    this.base = env.S3_FORCE_PATH_STYLE
      ? `${endpoint}/${env.S3_BUCKET}`
      : endpoint.replace("://", `://${env.S3_BUCKET}.`);
  }

  private url(key: string) {
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), {
      method: "PUT",
      body: new Uint8Array(body), // an ArrayBuffer-backed copy, as fetch wants
      headers: { "content-type": contentType },
    });
    if (!res.ok) throw new Error(`Storage put failed (${res.status})`);
  }

  async delete(key: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`Storage delete failed (${res.status})`);
  }

  async signedUrl(key: string, seconds = 600): Promise<string> {
    const u = new URL(this.url(key));
    u.searchParams.set("X-Amz-Expires", String(seconds));
    const signed = await this.client.sign(u.toString(), {
      method: "GET",
      aws: { signQuery: true },
    });
    return signed.url;
  }
}

/** Tests only. Keeps objects in memory and returns fake links. */
export class MemoryStorage extends Storage {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async signedUrl(key: string): Promise<string> {
    return `memory://${key}`;
  }
}

/**
 * No storage set up (production without S3_* settings). The API still starts; uploads are refused in
 * plain words and the problem is logged, so an operator sees what to fix.
 */
export class NoStorage extends Storage {
  private readonly logger = new Logger("Storage");

  constructor() {
    super();
    this.logger.warn(
      "File storage is not set up (S3_ENDPOINT is empty): logo and import uploads are switched off",
    );
  }

  async put(): Promise<void> {
    throw new AppProblem(
      "SERVICE_UNAVAILABLE",
      "File uploads are not set up yet. Please contact support.",
    );
  }

  async delete(): Promise<void> {}

  async signedUrl(): Promise<string> {
    throw new AppProblem(
      "SERVICE_UNAVAILABLE",
      "File uploads are not set up yet. Please contact support.",
    );
  }
}
