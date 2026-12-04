"use client";

import { circlePolygon, type GeoPolygon, polygonCenter, type Position } from "@guardops/shared";
import { Circle, Eraser, Check, Pentagon, Undo2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import type { Feature } from "geojson";
import type { GeoJSONSource, Map as MlMap, MapMouseEvent } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { Button } from "@/components/ui/button";

/** OSM-based tiles; set NEXT_PUBLIC_MAP_STYLE_URL to use another provider (DECISIONS D-027). */
export const MAP_STYLE_URL =
  process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? "https://tiles.openfreemap.org/styles/liberty";
/** Freetown — where the map opens when nothing is drawn yet and no address was found. */
const DEFAULT_CENTER: Position = [-13.2317, 8.4657];

type Mode = "view" | "shape" | "circle";

export interface SiteMapProps {
  boundary: GeoPolygon | null;
  radiusM: number | null;
  /** Leave out for a read-only map. */
  onChange?: (boundary: GeoPolygon | null, radiusM: number | null) => void;
  /** Move the map here (e.g. after an address search). */
  focus?: Position | null;
  /** Checkpoints shown as dots. */
  points?: { id: string; label: string; position: Position }[];
  className?: string;
}

const emptyFc = { type: "FeatureCollection" as const, features: [] };

/**
 * Site boundary drawing (spec §12.2): "Draw shape" — tap the corners, then Finish; or "Draw circle" — tap
 * the middle, then set the size. The server checks the shape again (lines crossing, too small/big).
 */
export function SiteMap({ boundary, radiusM, onChange, focus, points, className }: SiteMapProps) {
  const t = useTranslations("sites.map");
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState<Position[]>([]);
  const [circleCenter, setCircleCenter] = useState<Position | null>(
    boundary && radiusM ? polygonCenter(boundary) : null,
  );
  const [radius, setRadius] = useState(radiusM ?? 100);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // Create the map once.
  useEffect(() => {
    let cancelled = false;
    let m: MlMap | undefined;
    void import("maplibre-gl")
      .then(({ default: ml }) => {
        if (cancelled || !el.current) return;
        m = new ml.Map({
          container: el.current,
          style: MAP_STYLE_URL,
          center: boundary ? polygonCenter(boundary) : (focus ?? DEFAULT_CENTER),
          zoom: boundary || focus ? 17 : 12,
          attributionControl: { compact: true },
        });
        m.addControl(new ml.NavigationControl({ showCompass: false }), "top-right");
        m.on("load", () => {
          m!.addSource("boundary", { type: "geojson", data: emptyFc });
          m!.addSource("draft", { type: "geojson", data: emptyFc });
          m!.addSource("points", { type: "geojson", data: emptyFc });
          m!.addLayer({
            id: "boundary-fill",
            type: "fill",
            source: "boundary",
            paint: { "fill-color": "#0f766e", "fill-opacity": 0.2 },
          });
          m!.addLayer({
            id: "boundary-line",
            type: "line",
            source: "boundary",
            paint: { "line-color": "#0f766e", "line-width": 3 },
          });
          m!.addLayer({
            id: "draft-line",
            type: "line",
            source: "draft",
            paint: { "line-color": "#b45309", "line-width": 2, "line-dasharray": [2, 1] },
          });
          m!.addLayer({
            id: "draft-dots",
            type: "circle",
            source: "draft",
            filter: ["==", "$type", "Point"],
            paint: {
              "circle-radius": 6,
              "circle-color": "#b45309",
              "circle-stroke-color": "#fff",
              "circle-stroke-width": 2,
            },
          });
          m!.addLayer({
            id: "points",
            type: "circle",
            source: "points",
            paint: {
              "circle-radius": 7,
              "circle-color": "#1d4ed8",
              "circle-stroke-color": "#fff",
              "circle-stroke-width": 2,
            },
          });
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
    // The map is created once; later prop changes are applied by the effects below.
  }, []);

  // Clicks add corners (shape) or set the middle (circle).
  useEffect(() => {
    const m = map.current;
    if (!m || !ready || !onChange) return;
    const onClick = (e: MapMouseEvent) => {
      const p: Position = [round(e.lngLat.lng), round(e.lngLat.lat)];
      if (modeRef.current === "shape") setDraft((d) => [...d, p]);
      if (modeRef.current === "circle") {
        setCircleCenter(p);
        onChange(circlePolygon(p, radius), radius);
      }
    };
    m.on("click", onClick);
    m.getCanvas().style.cursor = mode === "view" ? "" : "crosshair";
    return () => {
      m.off("click", onClick);
    };
  }, [ready, mode, radius, onChange]);

  useEffect(() => {
    if (!ready) return;
    (map.current?.getSource("boundary") as GeoJSONSource | undefined)?.setData(
      boundary ? { type: "Feature", geometry: boundary, properties: {} } : emptyFc,
    );
  }, [ready, boundary]);

  useEffect(() => {
    if (!ready) return;
    const features: Feature[] = draft.map((p) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: p },
      properties: {},
    }));
    if (draft.length > 1)
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: draft },
        properties: {},
      });
    (map.current?.getSource("draft") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features,
    });
  }, [ready, draft]);

  useEffect(() => {
    if (!ready) return;
    (map.current?.getSource("points") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: (points ?? []).map((p) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: p.position },
        properties: { label: p.label },
      })),
    });
  }, [ready, points]);

  useEffect(() => {
    if (ready && focus) map.current?.flyTo({ center: focus, zoom: 17 });
  }, [ready, focus]);

  function finishShape() {
    if (draft.length < 3 || !onChange) return;
    onChange({ type: "Polygon", coordinates: [[...draft, draft[0]!]] }, null);
    setDraft([]);
    setMode("view");
  }

  function setCircleRadius(r: number) {
    setRadius(r);
    if (circleCenter && onChange) onChange(circlePolygon(circleCenter, r), r);
  }

  return (
    <div className={className}>
      {onChange ? (
        <div
          className="mb-2 flex flex-wrap items-center gap-2"
          role="toolbar"
          aria-label={t("tools")}
        >
          <Button
            type="button"
            size="sm"
            variant={mode === "shape" ? "primary" : "secondary"}
            icon={Pentagon}
            onClick={() => {
              setMode("shape");
              setDraft([]);
            }}
          >
            {t("drawShape")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === "circle" ? "primary" : "secondary"}
            icon={Circle}
            onClick={() => setMode("circle")}
          >
            {t("drawCircle")}
          </Button>
          {mode === "shape" ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                icon={Undo2}
                disabled={!draft.length}
                onClick={() => setDraft((d) => d.slice(0, -1))}
              >
                {t("undo")}
              </Button>
              <Button
                type="button"
                size="sm"
                icon={Check}
                disabled={draft.length < 3}
                onClick={finishShape}
              >
                {t("finish")}
              </Button>
            </>
          ) : null}
          {boundary ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              icon={Eraser}
              onClick={() => {
                onChange(null, null);
                setCircleCenter(null);
                setDraft([]);
              }}
            >
              {t("clear")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {mode === "circle" && onChange ? (
        <label className="mb-2 flex items-center gap-3 text-sm font-medium">
          {t("size", { metres: radius })}
          <input
            type="range"
            min={10}
            max={2000}
            step={10}
            value={radius}
            onChange={(e) => setCircleRadius(Number(e.target.value))}
            className="w-56"
          />
        </label>
      ) : null}
      <p className="mb-2 text-sm text-muted-foreground" aria-live="polite">
        {mode === "shape"
          ? t("shapeHelp", { count: draft.length })
          : mode === "circle"
            ? t("circleHelp")
            : boundary
              ? ""
              : onChange
                ? t("startHelp")
                : ""}
      </p>
      <div
        ref={el}
        className="h-96 w-full overflow-hidden rounded-lg border bg-muted"
        role="application"
        aria-label={t("label")}
      />
      {failed ? <p className="mt-2 text-sm text-status-warn-fg">{t("failed")}</p> : null}
    </div>
  );
}

/** 6 decimals ≈ 10 cm — plenty for a boundary, and keeps the saved shape small. */
function round(n: number) {
  return Math.round(n * 1e6) / 1e6;
}
