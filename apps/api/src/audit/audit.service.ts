import { Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import type { RequestCtx } from "../auth/principal.js";

export interface AuditActor {
  type: "user" | "platform" | "system";
  id?: string | null;
  name?: string | null;
}

export interface AuditEntry {
  tenantId: string;
  actor: AuditActor;
  action: string;
  targetType?: string;
  targetId?: string | null;
  data?: Record<string, unknown>;
  ctx?: RequestCtx;
}

/** Keys never written to the audit log, wherever they appear. */
const SECRET_KEYS = /pass(word)?|pin|secret|token|code|hash/i;

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "[redacted]" : redact(v)]),
    );
  }
  return value;
}

/** Top-level keys whose values differ — keeps audit rows small but useful ("what changed"). */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, unknown> {
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      changed[key] = { from: before[key], to: after[key] };
  }
  return changed;
}

/**
 * Writes to the append-only audit log in the SAME transaction as the change, so a change can't happen
 * without its audit row (and vice versa).
 */
@Injectable()
export class AuditService {
  async record(tx: Tx, e: AuditEntry): Promise<void> {
    await tx.insert(schema.auditLogs).values({
      id: newId(),
      tenantId: e.tenantId,
      actorType: e.actor.type,
      actorId: e.actor.id ?? null,
      actorName: e.actor.name ?? null,
      action: e.action,
      targetType: e.targetType ?? null,
      targetId: e.targetId ?? null,
      requestId: e.ctx?.requestId ?? null,
      ip: e.ctx?.ip ?? null,
      userAgent: e.ctx?.userAgent ?? null,
      data: (redact(e.data ?? {}) as Record<string, unknown>) ?? {},
    });
  }
}
