"use client";

import { formatMoney, money, type UiStatus } from "@guardops/shared";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { StatusChip } from "@/components/ui/status-chip";

interface DemoRow {
  id: string;
  name: string;
  badge: string;
  site: string;
  status: UiStatus;
  salaryMinor: bigint;
  patrolPct: number;
}

const FIRST = [
  "Mohamed",
  "Fatmata",
  "Ibrahim",
  "Aminata",
  "Abu",
  "Mariama",
  "Alhaji",
  "Isatu",
  "Sorie",
  "Kadiatu",
];
const LAST = [
  "Kamara",
  "Sesay",
  "Conteh",
  "Bangura",
  "Koroma",
  "Turay",
  "Jalloh",
  "Kanu",
  "Mansaray",
  "Fofanah",
];
const SITES = [
  "Lumley Bank",
  "Aberdeen Hotel",
  "Wilberforce Embassy",
  "Kissy Mall",
  "Hill Station NGO",
  "Congo Cross Depot",
];
const STATUSES: UiStatus[] = ["ok", "ok", "ok", "ok", "warn", "danger", "idle"];

/** Deterministic fake rows (no Math.random, so server and client renders match). DEMO DATA ONLY. */
function makeRows(n: number): DemoRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: String(i),
    name: `${FIRST[i % FIRST.length]} ${LAST[(i * 7) % LAST.length]}`,
    badge: `G-${String(10000 + i)}`,
    site: SITES[(i * 3) % SITES.length]!,
    status: STATUSES[(i * 5) % STATUSES.length]!,
    salaryMinor: BigInt(250_000 + ((i * 37) % 20) * 10_000),
    patrolPct: 60 + ((i * 13) % 41),
  }));
}

const features = tableFeatures({});
const helper = createColumnHelper<typeof features, DemoRow>();
const ROW_HEIGHT = 52;
const GRID = "grid grid-cols-[minmax(180px,2fr)_100px_minmax(160px,1.5fr)_140px_150px_100px]";

function patrolStatus(pct: number): UiStatus {
  return pct >= 90 ? "ok" : pct >= 70 ? "warn" : "danger"; // §10.6 thresholds
}

export function DemoTable() {
  const t = useTranslations();
  const [data] = useState(() => makeRows(5000));
  const [columns] = useState(() =>
    helper.columns([
      helper.accessor("name", { header: () => t("devUi.columns.staff") }),
      helper.accessor("badge", { header: () => t("devUi.columns.badge") }),
      helper.accessor("site", { header: () => t("devUi.columns.site") }),
      helper.accessor("status", {
        header: () => t("devUi.columns.status"),
        cell: (info) => {
          const s = info.getValue();
          const label = {
            ok: t("status.onDuty"),
            warn: t("status.late"),
            danger: t("status.absent"),
            idle: t("status.offDuty"),
          }[s];
          return <StatusChip status={s} label={label} size="sm" />;
        },
      }),
      helper.accessor("salaryMinor", {
        header: () => <span className="block text-right">{t("devUi.columns.salary")}</span>,
        cell: (info) => (
          <span className="num block">{formatMoney(money(info.getValue(), "SLE"), "en")}</span>
        ),
      }),
      helper.accessor("patrolPct", {
        header: () => <span className="block text-right">{t("devUi.columns.patrols")}</span>,
        cell: (info) => {
          const v = info.getValue();
          const color = {
            ok: "text-status-ok-fg",
            warn: "text-status-warn-fg",
            danger: "text-status-danger-fg",
            idle: "",
          }[patrolStatus(v)];
          return <span className={`num block font-semibold ${color}`}>{v}%</span>;
        },
      }),
    ]),
  );

  const table = useTable({ features, columns, data });
  const rows = table.getRowModel().rows;
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index]!.id,
    overscan: 8,
  });

  return (
    <div className="overflow-hidden rounded-lg border bg-card shadow-sm">
      <div
        ref={scrollRef}
        className="h-[420px] overflow-auto"
        role="table"
        aria-rowcount={rows.length}
      >
        <div className="min-w-[860px]">
          <div role="rowgroup" className="sticky top-0 z-10 border-b bg-muted">
            {table.getHeaderGroups().map((group) => (
              <div key={group.id} role="row" className={`${GRID} h-11 items-center gap-4 px-4`}>
                {group.headers.map((header) => (
                  <div
                    key={header.id}
                    role="columnheader"
                    className="text-sm font-semibold text-muted-foreground"
                  >
                    {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div role="rowgroup" style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index]!;
              return (
                <div
                  key={row.id}
                  role="row"
                  aria-rowindex={item.index + 2}
                  className={`${GRID} absolute inset-x-0 items-center gap-4 border-b px-4 text-sm hover:bg-muted/60`}
                  style={{ height: ROW_HEIGHT, transform: `translateY(${item.start}px)` }}
                >
                  {row.getAllCells().map((cell) => (
                    <div key={cell.id} role="cell" className="truncate">
                      <table.FlexRender cell={cell} />
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
