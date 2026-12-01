/**
 * Patrol slot calculator — Phase 5 (spec §10.2).
 * Module boundary only for now. The pure function `computeSlots()` will live here and be used by
 * API, worker, admin and guard app alike. Nothing in the product calls this module yet.
 */
export const PATROL_MODULE_PHASE = 5 as const;

/** Bitmap width for patrol_status slot maps (§10.5): covers 24 h at 15-minute intervals. */
export const PATROL_MAX_SLOTS = 128 as const;
