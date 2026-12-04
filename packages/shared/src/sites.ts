/**
 * Clients, sites, posts and checkpoints (spec §8 "Sites and scheduling", §12.2 Sites) and the patrol
 * settings inheritance company → site → post (§10.1: the most specific wins).
 */
import { z } from "zod";
import { PatrolSettings } from "./tenant-settings";

// ── Geometry (GeoJSON, SRID 4326: [longitude, latitude]) ────────────────────────────────────────────

export const Lon = z.number().min(-180).max(180);
export const Lat = z.number().min(-90).max(90);
export const Position = z.tuple([Lon, Lat]);
export type Position = z.infer<typeof Position>;

export const GeoPoint = z.object({ type: z.literal("Point"), coordinates: Position });
export type GeoPoint = z.infer<typeof GeoPoint>;

/** Max corners in a drawn boundary — plenty for any building or compound, small enough to check fast. */
export const MAX_BOUNDARY_POINTS = 200;
/** A site boundary larger than this is almost certainly a drawing mistake (25 km²). */
export const MAX_BOUNDARY_AREA_M2 = 25_000_000;
/** And smaller than this can't be checked with phone GPS (a 10 m × 10 m square). */
export const MIN_BOUNDARY_AREA_M2 = 100;

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Approximate area of a lon/lat ring in m² (spherical excess; ±0.5% — only used for sanity limits). */
export function ringAreaM2(ring: Position[]): number {
  let total = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [lon1, lat1] = ring[i]!;
    const [lon2, lat2] = ring[i + 1]!;
    total += rad(lon2 - lon1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)));
  }
  return Math.abs((total * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2);
}

/** Great-circle distance in metres. */
export function distanceM(a: Position, b: Position): number {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A circle drawn as a polygon with `steps` corners (sites drawn "by radius", §12.2). */
export function circlePolygon(center: Position, radiusM: number, steps = 48): GeoPolygon {
  const [lon, lat] = center;
  const ring: Position[] = [];
  const angular = radiusM / EARTH_RADIUS_M;
  for (let i = 0; i < steps; i++) {
    const bearing = (2 * Math.PI * i) / steps;
    const lat2 = Math.asin(
      Math.sin(rad(lat)) * Math.cos(angular) +
        Math.cos(rad(lat)) * Math.sin(angular) * Math.cos(bearing),
    );
    const lon2 =
      rad(lon) +
      Math.atan2(
        Math.sin(bearing) * Math.sin(angular) * Math.cos(rad(lat)),
        Math.cos(angular) - Math.sin(rad(lat)) * Math.sin(lat2),
      );
    ring.push([round7((lon2 * 180) / Math.PI), round7((lat2 * 180) / Math.PI)]);
  }
  ring.push(ring[0]!);
  return { type: "Polygon", coordinates: [ring] };
}

/** 7 decimals ≈ 1 cm — more precision than GPS, fewer bytes. */
function round7(n: number): number {
  return Math.round(n * 1e7) / 1e7;
}

/** Simple centre (average of the corners), good enough for map focus and "distance to site". */
export function polygonCenter(p: GeoPolygon): Position {
  const ring = p.coordinates[0]!.slice(0, -1);
  const lon = ring.reduce((s, c) => s + c[0], 0) / ring.length;
  const lat = ring.reduce((s, c) => s + c[1], 0) / ring.length;
  return [round7(lon), round7(lat)];
}

function segmentsCross(a: Position, b: Position, c: Position, d: Position): boolean {
  const o = (p: Position, q: Position, r: Position) =>
    Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

/** True if any two non-neighbouring edges cross (a "bow-tie" shape). */
export function selfIntersects(ring: Position[]): boolean {
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // first and last edges share a corner
      if (segmentsCross(ring[i]!, ring[i + 1]!, ring[j]!, ring[j + 1]!)) return true;
    }
  }
  return false;
}

/** A site boundary: one outer ring, closed, no holes, sensible size, edges don't cross. */
export const GeoPolygon = z
  .object({
    type: z.literal("Polygon"),
    coordinates: z
      .array(
        z
          .array(Position)
          .min(4)
          .max(MAX_BOUNDARY_POINTS + 1),
      )
      .length(1),
  })
  .superRefine((p, ctx) => {
    const ring = p.coordinates[0]!;
    const [f, l] = [ring[0]!, ring[ring.length - 1]!];
    if (f[0] !== l[0] || f[1] !== l[1]) {
      ctx.addIssue({ code: "custom", message: "The boundary must be a closed shape" });
      return;
    }
    if (selfIntersects(ring)) {
      ctx.addIssue({ code: "custom", message: "The boundary lines cross. Draw it again" });
      return;
    }
    const area = ringAreaM2(ring);
    if (area < MIN_BOUNDARY_AREA_M2)
      ctx.addIssue({ code: "custom", message: "The boundary is too small for phone GPS" });
    if (area > MAX_BOUNDARY_AREA_M2)
      ctx.addIssue({ code: "custom", message: "The boundary is too big. Draw only the site" });
  });
export type GeoPolygon = z.infer<typeof GeoPolygon>;

// ── Patrol settings inheritance (§10.1) ────────────────────────────────────────────────────────────

type PatrolSettingsT = z.infer<typeof PatrolSettings>;
export const PATROL_FIELDS = [
  "enabled",
  "intervalMinutes",
  "earlyWindowMinutes",
  "graceMinutes",
  "mode",
  "note",
  "alertAfterMissed",
  "lowMovementCheck",
] as const satisfies readonly (keyof PatrolSettingsT)[];

/** A site or post override: every field optional; a missing field means "same as above". */
export const PatrolOverride = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(15).max(120),
    earlyWindowMinutes: z.number().int().min(0).max(15),
    graceMinutes: z.number().int().min(0).max(30),
    mode: z.enum(["tick", "checkpoints"]),
    note: z.enum(["optional", "required_on_issue"]),
    alertAfterMissed: z.number().int().min(1).max(5),
    lowMovementCheck: z.boolean(),
  })
  .partial()
  .strict();
export type PatrolOverride = z.infer<typeof PatrolOverride>;

export type PatrolSource = "company" | "site" | "post";
export interface ResolvedPatrolSettings {
  settings: PatrolSettingsT;
  /** Where each value came from, for the "Same as company" hints in the UI. */
  source: Record<(typeof PATROL_FIELDS)[number], PatrolSource>;
}

/**
 * The patrol settings in force for a post: company default → site → post (most specific wins).
 * Returns the merged settings or the plain-words reason they don't fit together.
 */
export function resolvePatrolSettings(
  company: PatrolSettingsT,
  site?: PatrolOverride | null,
  post?: PatrolOverride | null,
): { ok: true; value: ResolvedPatrolSettings } | { ok: false; message: string } {
  const merged = { ...company } as Record<string, unknown>;
  const source = Object.fromEntries(PATROL_FIELDS.map((f) => [f, "company"])) as Record<
    (typeof PATROL_FIELDS)[number],
    PatrolSource
  >;
  for (const [layer, name] of [
    [site, "site"],
    [post, "post"],
  ] as const) {
    if (!layer) continue;
    for (const f of PATROL_FIELDS) {
      if (layer[f] !== undefined) {
        merged[f] = layer[f];
        source[f] = name;
      }
    }
  }
  const parsed = PatrolSettings.safeParse(merged);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "These settings don't fit" };
  }
  return { ok: true, value: { settings: parsed.data, source } };
}

// ── Request schemas ────────────────────────────────────────────────────────────────────────────────

const Name = z.string().trim().min(2, "Please type a name").max(120);
const OptionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => (s === "" ? null : s))
    .nullable()
    .optional();

export const ClientInput = z.object({
  name: Name,
  contactName: OptionalText(120),
  contactPhone: OptionalText(40),
  contactEmail: z
    .union([z.literal(""), z.string().trim().toLowerCase().pipe(z.email("Check the email"))])
    .transform((s) => (s === "" ? null : s))
    .nullable()
    .optional(),
  notes: OptionalText(2000),
});
export type ClientInput = z.infer<typeof ClientInput>;

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const SiteInput = z.object({
  clientId: z.uuid().nullable().optional(),
  name: Name,
  address: OptionalText(300),
  /** Defaults to the company time zone. */
  timezone: z.string().refine(isTimeZone, "Pick a time zone").optional(),
  boundary: GeoPolygon,
  /** Set when the boundary was drawn as a circle, so it can be edited as a circle again. */
  radiusM: z.number().int().min(10).max(2000).nullable().optional(),
  indoor: z.boolean().default(false),
  /** GPS accuracy limit for this site (null = company setting). Indoor sites usually need more. */
  accuracyThresholdM: z.number().int().min(10).max(200).nullable().optional(),
  patrolOverrides: PatrolOverride.nullable().optional(),
});
export type SiteInput = z.infer<typeof SiteInput>;

export const PostInput = z.object({
  name: Name,
  /** Post orders: what the guard must do here (§8). */
  instructions: OptionalText(4000),
  patrolOverrides: PatrolOverride.nullable().optional(),
});
export type PostInput = z.infer<typeof PostInput>;

export const CheckpointInput = z.object({
  label: z.string().trim().min(1, "Please type a name").max(80),
  location: GeoPoint.nullable().optional(),
});
export type CheckpointInput = z.infer<typeof CheckpointInput>;

/** The text inside a printed checkpoint QR code. The tag id is random; nothing else is readable. */
export const CHECKPOINT_QR_PREFIX = "guardops:cp:v1:";
export function checkpointQrPayload(tagUid: string): string {
  return `${CHECKPOINT_QR_PREFIX}${tagUid}`;
}
