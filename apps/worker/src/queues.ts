import { z } from "zod";

/**
 * Queue names and job payload schemas. Every tenant-scoped job payload carries `tenantId` (spec §7
 * namespacing); the platform-level `system` queue is the only exception.
 */
export const QUEUES = {
  system: "system",
} as const;

export const HeartbeatJob = z.object({ sentAt: z.string().datetime() });
export type HeartbeatJob = z.infer<typeof HeartbeatJob>;
