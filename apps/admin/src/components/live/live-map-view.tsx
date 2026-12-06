"use client";

import type { LiveRoute, LiveSite, Position, UiStatus } from "@guardops/shared";
import { status as statusColours } from "@guardops/ui-tokens";
import type { FeatureCollection } from "geojson";
import type { GeoJSONSource, Map as MlMap, MapLayerMouseEvent } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { MAP_STYLE_URL } from "@/components/map/site-map";
import type { PinnedGuard } from "@/lib/live";

const FREETOWN: Position = [-13.2317, 8.4657];
const C = statusColours.light;
const STATUSES: UiStatus[] = ["ok", "warn", "danger", "idle"];

/**
 * A pin per status with its own SHAPE inside (✓ ! ✕ –), so colour is never the only signal (§5.1).
 * Drawn on a canvas once and added to the map as images.
 */
function pinImage(s: UiStatus): ImageData | null {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.beginPath();
  g.arc(32, 32, 26, 0, Math.PI * 2);
  g.fillStyle = C[s].solid;
  g.fill();
  g.lineWidth = 6;
  g.strokeStyle = "#ffffff";
  g.stroke();
  g.strokeStyle = C[s].onSolid;
  g.fillStyle = C[s].onSolid;
  g.lineWidth = 6;
  g.lineCap = "round";
  g.beginPath();
  if (s === "ok") {
    g.moveTo(20, 33);
    g.lineTo(28, 41);
    g.lineTo(44, 24);
    g.stroke();
  } else if (s === "warn") {
    g.moveTo(32, 18);
    g.lineTo(32, 36);
    g.stroke();
    g.beginPath();
    g.arc(32, 45, 3.5, 0, Math.PI * 2);
    g.fill();
  } else if (s === "danger") {
    g.moveTo(23, 23);
    g.lineTo(41, 41);
    g.moveTo(41, 23);
    g.lineTo(23, 41);
    g.stroke();
  } else {
    g.moveTo(22, 32);
    g.lineTo(42, 32);
    g.stroke();
  }
  return g.getImageData(0, 0, size, size);
}

const fc = (features: FeatureCollection["features"] = []): FeatureCollection => ({
  type: "FeatureCollection",
  features,
});

export interface LiveMapViewProps {
  guards: PinnedGuard[];
  sites: LiveSite[];
  selectedId: string | null;
  route: LiveRoute | null;
  onSelect: (guardId: string) => void;
  label: string;
  failedText: string;
}

/** The live map (spec §12.2): clustered guard pins coloured by status; the chosen guard's route. */
export function LiveMapView({
  guards,
  sites,
  selectedId,
  route,
  onSelect,
  label,
  failedText,
}: LiveMapViewProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const fitted = useRef(false);
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => {
    let cancelled = false;
    let m: MlMap | undefined;
    void import("maplibre-gl")
      .then(({ default: ml }) => {
        if (cancelled || !el.current) return;
        m = new ml.Map({
          container: el.current,
          style: MAP_STYLE_URL,
          center: FREETOWN,
          zoom: 12,
          attributionControl: { compact: true },
        });
        m.addControl(new ml.NavigationControl({ showCompass: false }), "top-right");
        m.on("load", () => {
          const mm = m!;
          for (const s of STATUSES) {
            const img = pinImage(s);
            if (img) mm.addImage(`pin-${s}`, img, { pixelRatio: 2 });
          }
          mm.addSource("sites", { type: "geojson", data: fc() });
          mm.addSource("route", { type: "geojson", data: fc() });
          mm.addSource("guards", {
            type: "geojson",
            data: fc(),
            cluster: true,
            clusterRadius: 45,
            clusterMaxZoom: 15,
            clusterProperties: {
              danger: ["+", ["case", ["==", ["get", "status"], "danger"], 1, 0]],
              warn: ["+", ["case", ["==", ["get", "status"], "warn"], 1, 0]],
            },
          });
          mm.addLayer({
            id: "sites",
            type: "circle",
            source: "sites",
            paint: {
              "circle-radius": 5,
              "circle-color": "#475569",
              "circle-stroke-color": "#fff",
              "circle-stroke-width": 2,
            },
          });
          mm.addLayer({
            id: "site-names",
            type: "symbol",
            source: "sites",
            minzoom: 13,
            layout: {
              "text-field": ["get", "name"],
              "text-size": 12,
              "text-offset": [0, 1.2],
              "text-anchor": "top",
            },
            paint: { "text-color": "#334155", "text-halo-color": "#fff", "text-halo-width": 1.5 },
          });
          mm.addLayer({
            id: "route-line",
            type: "line",
            source: "route",
            filter: ["==", "$type", "LineString"],
            paint: { "line-color": "#1d4ed8", "line-width": 3, "line-opacity": 0.8 },
          });
          mm.addLayer({
            id: "clusters",
            type: "circle",
            source: "guards",
            filter: ["has", "point_count"],
            paint: {
              // A cluster takes the colour of its worst guard (red beats amber beats green).
              "circle-color": [
                "case",
                [">", ["get", "danger"], 0],
                C.danger.solid,
                [">", ["get", "warn"], 0],
                C.warn.solid,
                C.ok.solid,
              ],
              "circle-radius": ["step", ["get", "point_count"], 16, 10, 20, 50, 26, 200, 32],
              "circle-stroke-color": "#fff",
              "circle-stroke-width": 3,
            },
          });
          mm.addLayer({
            id: "cluster-count",
            type: "symbol",
            source: "guards",
            filter: ["has", "point_count"],
            layout: { "text-field": ["get", "point_count_abbreviated"], "text-size": 13 },
            paint: { "text-color": "#fff", "text-halo-color": "#0f172a", "text-halo-width": 1 },
          });
          mm.addLayer({
            id: "selected",
            type: "circle",
            source: "guards",
            filter: ["==", ["get", "guardId"], ""],
            paint: {
              "circle-radius": 22,
              "circle-color": "transparent",
              "circle-stroke-color": "#1d4ed8",
              "circle-stroke-width": 4,
            },
          });
          mm.addLayer({
            id: "guard-pins",
            type: "symbol",
            source: "guards",
            filter: ["!", ["has", "point_count"]],
            layout: {
              "icon-image": ["concat", "pin-", ["get", "status"]],
              "icon-allow-overlap": true,
              "icon-size": 1,
            },
          });
          mm.on("click", "guard-pins", (e: MapLayerMouseEvent) => {
            const id = e.features?.[0]?.properties?.guardId;
            if (typeof id === "string") select.current(id);
          });
          mm.on("click", "clusters", (e: MapLayerMouseEvent) => {
            const f = e.features?.[0];
            const clusterId = f?.properties?.cluster_id;
            if (f?.geometry.type !== "Point" || clusterId === undefined) return;
            const center = f.geometry.coordinates as [number, number];
            void (mm.getSource("guards") as GeoJSONSource)
              .getClusterExpansionZoom(clusterId)
              .then((zoom) => mm.easeTo({ center, zoom }));
          });
          for (const layer of ["guard-pins", "clusters"]) {
            mm.on("mouseenter", layer, () => (mm.getCanvas().style.cursor = "pointer"));
            mm.on("mouseleave", layer, () => (mm.getCanvas().style.cursor = ""));
          }
          setReady(true);
        });
        m.on("error", (e) => {
          if ((e as { error?: { status?: number } }).error?.status) setFailed(true);
        });
        map.current = m;
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      m?.remove();
      map.current = null;
    };
  }, []);

  // Guards (only those with a position are on the map; the list shows everyone).
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const placed = guards.filter((g) => g.position);
    (m.getSource("guards") as GeoJSONSource | undefined)?.setData(
      fc(
        placed.map((g) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: [g.position!.lon, g.position!.lat] },
          properties: { guardId: g.guardId, status: g.status },
        })),
      ),
    );
    // First load: show everyone (or the company's sites when no one has a position yet).
    if (!fitted.current) {
      const pts: Position[] = placed.length
        ? placed.map((g) => [g.position!.lon, g.position!.lat])
        : sites.map((s) => s.center);
      if (pts.length) {
        fitted.current = true;
        const lons = pts.map((p) => p[0]);
        const lats = pts.map((p) => p[1]);
        m.fitBounds(
          [
            [Math.min(...lons), Math.min(...lats)],
            [Math.max(...lons), Math.max(...lats)],
          ],
          { padding: 60, maxZoom: 16, duration: 0 },
        );
      }
    }
  }, [ready, guards, sites]);

  useEffect(() => {
    if (!ready) return;
    (map.current?.getSource("sites") as GeoJSONSource | undefined)?.setData(
      fc(
        sites.map((s) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: s.center },
          properties: { name: s.name },
        })),
      ),
    );
  }, [ready, sites]);

  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    m.setFilter("selected", [
      "all",
      ["!", ["has", "point_count"]],
      ["==", ["get", "guardId"], selectedId ?? ""],
    ]);
    const g = guards.find((x) => x.guardId === selectedId);
    if (g?.position) m.easeTo({ center: [g.position.lon, g.position.lat], zoom: 16 });
    // Only when the choice changes, not on every position update.
  }, [ready, selectedId]);

  useEffect(() => {
    if (!ready) return;
    const coords = (route?.points ?? []).map((p) => [p.lon, p.lat]);
    (map.current?.getSource("route") as GeoJSONSource | undefined)?.setData(
      fc(
        coords.length > 1
          ? [
              {
                type: "Feature",
                geometry: { type: "LineString", coordinates: coords },
                properties: {},
              },
            ]
          : [],
      ),
    );
  }, [ready, route]);

  return (
    <div className="relative">
      <div
        ref={el}
        className="h-[60vh] min-h-96 w-full overflow-hidden rounded-lg border bg-muted"
        role="application"
        aria-label={label}
      />
      {failed ? <p className="mt-2 text-sm text-status-warn-fg">{failedText}</p> : null}
    </div>
  );
}
