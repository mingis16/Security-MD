/**
 * Drizzle schema. Tables arrive from Phase 1 (tenants, users, …).
 * Conventions (spec §8): UUID v7 ids generated in the app, created_at/updated_at on every table,
 * tenant_id first in every tenant-table index, money as bigint minor units + char(3) currency.
 */
export {};
