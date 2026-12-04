import { Logger } from "@nestjs/common";
import type { Env } from "../config/env.js";

export interface PlaceResult {
  label: string;
  lon: number;
  lat: number;
}

/**
 * Address search for the site map (spec §12.2 "Address search"). External service behind an interface
 * (spec §17). Search text is sent to the provider; nothing about the company or user is.
 */
export abstract class Geocoder {
  abstract search(query: string, countryCode?: string): Promise<PlaceResult[]>;
  abstract readonly enabled: boolean;
}

/** OpenStreetMap Nominatim. Its rules: max 1 request/second and a real User-Agent. Dev / low volume only. */
export class NominatimGeocoder extends Geocoder {
  readonly enabled = true;
  private last = 0;

  constructor(private readonly env: Env) {
    super();
  }

  async search(query: string, countryCode?: string): Promise<PlaceResult[]> {
    const wait = this.last + 1000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    const url = new URL("/search", this.env.NOMINATIM_URL);
    url.searchParams.set("q", query);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("limit", "6");
    if (countryCode) url.searchParams.set("countrycodes", countryCode.toLowerCase());
    const res = await fetch(url, {
      headers: { "user-agent": `${this.env.APP_NAME}/1.0 (self-hosted security workforce app)` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Geocoder failed (${res.status})`);
    const rows = (await res.json()) as { display_name: string; lon: string; lat: string }[];
    return rows.map((r) => ({ label: r.display_name, lon: Number(r.lon), lat: Number(r.lat) }));
  }
}

/** STUB: address search switched off (GEOCODER=none). Drawing on the map still works. */
export class NoGeocoder extends Geocoder {
  readonly enabled = false;
  private readonly logger = new Logger("Geocoder");

  async search(): Promise<PlaceResult[]> {
    this.logger.warn("STUB geocoder: address search is off (set GEOCODER=nominatim)");
    return [];
  }
}
