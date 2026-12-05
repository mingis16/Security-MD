/**
 * Minimal object storage for background jobs (the worker). The API has its own richer `Storage`
 * (signed links, "not set up" errors); both use the same key layout: `tenants/{tenantId}/...`.
 */
import { AwsClient } from "aws4fetch";

export interface ObjectStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

/** MinIO locally, S3 / Cloudflare R2 in production. */
export class S3ObjectStore implements ObjectStore {
  private readonly client: AwsClient;
  private readonly base: string;

  constructor(c: S3Config) {
    this.client = new AwsClient({
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      region: c.region,
      service: "s3",
    });
    const endpoint = c.endpoint.replace(/\/$/, "");
    this.base = c.forcePathStyle
      ? `${endpoint}/${c.bucket}`
      : endpoint.replace("://", `://${c.bucket}.`);
  }

  private url(key: string) {
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.client.fetch(this.url(key));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Storage get failed (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), {
      method: "PUT",
      body: new Uint8Array(body),
      headers: { "content-type": contentType },
    });
    if (!res.ok) throw new Error(`Storage put failed (${res.status})`);
  }

  async delete(key: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`Storage delete failed (${res.status})`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where a clock-in selfie lives (spec §9.4). `raw` is what the phone uploaded (untrusted, deleted
 * after stamping); `final` is the stamped copy. Built only from ids the server already checked.
 */
export function selfieKeys(tenantId: string, guardId: string, photoId: string) {
  for (const id of [tenantId, guardId, photoId]) {
    if (!UUID.test(id)) throw new Error("selfieKeys: bad id");
  }
  return {
    raw: `tenants/${tenantId}/selfies/raw/${guardId}/${photoId}.jpg`,
    final: `tenants/${tenantId}/selfies/${guardId}/${photoId}.jpg`,
  };
}

/** Registered face photo of a guard (Phase 4). Uploaded raw like a selfie, then cleaned by the worker. */
export function faceKey(tenantId: string, guardId: string, photoId: string): string {
  for (const id of [tenantId, guardId, photoId]) {
    if (!UUID.test(id)) throw new Error("faceKey: bad id");
  }
  return `tenants/${tenantId}/faces/${guardId}/${photoId}.jpg`;
}

/** The raw key for a final selfie key (the reverse of `selfieKeys`), or null if it isn't one. */
export function rawSelfieKey(finalKey: string): string | null {
  const m = /^tenants\/([0-9a-f-]{36})\/selfies\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.jpg$/i.exec(
    finalKey,
  );
  return m ? selfieKeys(m[1]!, m[2]!, m[3]!).raw : null;
}

/**
 * Patrol evidence (Phase 5). Photos are uploaded raw like a selfie (`selfieKeys(...).raw`) and cleaned
 * by the worker into `photo`; voice notes are uploaded straight to `voice` (m4a, ≤ 30 s).
 */
export function patrolMediaKeys(tenantId: string, guardId: string, id: string) {
  for (const x of [tenantId, guardId, id]) {
    if (!UUID.test(x)) throw new Error("patrolMediaKeys: bad id");
  }
  return {
    photo: `tenants/${tenantId}/patrols/${guardId}/${id}.jpg`,
    voice: `tenants/${tenantId}/patrols/${guardId}/${id}.m4a`,
  };
}
