import {
  CalendarDays,
  CircleCheck,
  Circle,
  MapPin,
  Smartphone,
  UserPlus,
  Users,
} from "lucide-react";
import { getTranslations } from "next-intl/server";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const STEPS = [
  { key: "sites", icon: MapPin },
  { key: "staff", icon: Users },
  { key: "schedule", icon: CalendarDays },
  { key: "supervisors", icon: UserPlus },
  { key: "app", icon: Smartphone },
] as const;

/** New-agency setup checklist with progress (§5.3). */
export async function SetupChecklist({ done }: { done: number }) {
  const t = await getTranslations("setup");
  const pct = Math.round((done / STEPS.length) * 100);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <p className="text-sm text-muted-foreground">
          {t("progress", { done, total: STEPS.length })}
        </p>
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full bg-status-ok transition-all" style={{ width: `${pct}%` }} />
        </div>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-1">
          {STEPS.map(({ key, icon: Icon }, i) => {
            const isDone = i < done;
            return (
              <li
                key={key}
                className={cn(
                  "flex h-12 items-center gap-3 rounded-md px-3 [&_svg]:size-5",
                  isDone ? "text-muted-foreground line-through" : "hover:bg-muted",
                )}
              >
                {isDone ? (
                  <CircleCheck className="text-status-ok-fg" aria-hidden />
                ) : (
                  <Circle aria-hidden />
                )}
                <span className="font-semibold tabular-nums">{i + 1}.</span>
                <Icon className="text-muted-foreground" aria-hidden />
                <span className="font-medium">{t(key)}</span>
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}
