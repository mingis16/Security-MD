import type { UiStatus } from "@guardops/shared";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("rounded-lg border bg-card text-foreground shadow-sm", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1 p-6 pb-3", className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn("text-lg font-semibold leading-tight", className)} {...props} />;
}

export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-6 pt-0", className)} {...props} />;
}

const ACCENT: Record<UiStatus, string> = {
  ok: "text-status-ok-fg bg-status-ok-bg",
  warn: "text-status-warn-fg bg-status-warn-bg",
  danger: "text-status-danger-fg bg-status-danger-bg",
  idle: "text-status-idle-fg bg-status-idle-bg",
};

/** Big summary card for the admin Home (§5.3): icon + plain label + large number. */
export function StatCard({
  icon: Icon,
  label,
  value,
  status = "idle",
  hint,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  status?: UiStatus;
  hint?: string;
}) {
  return (
    <Card className="p-5" data-status={status}>
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "inline-flex size-10 items-center justify-center rounded-md [&_svg]:size-5",
            ACCENT[status],
          )}
        >
          <Icon aria-hidden />
        </span>
        <span className="text-sm font-medium text-muted-foreground">{label}</span>
      </div>
      <p className="mt-4 text-4xl font-bold tabular-nums tracking-tight">{value}</p>
      {hint ? <p className="mt-1 text-sm text-muted-foreground">{hint}</p> : null}
    </Card>
  );
}
