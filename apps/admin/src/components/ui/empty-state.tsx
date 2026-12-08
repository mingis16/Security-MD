import type { LucideIcon } from "lucide-react";
import { Plus } from "lucide-react";
import { Button } from "./button";

/** Empty pages say in one sentence what the page is for, with a big "Add your first …" button (§5.3). */
export function EmptyState({
  icon: Icon,
  title,
  body,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  /** Leave out when there is nothing to add here (e.g. invoices come from the platform). */
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed bg-card px-6 py-12 text-center">
      <span className="mb-4 inline-flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-7">
        <Icon aria-hidden />
      </span>
      <h3 className="text-lg font-semibold">{title}</h3>
      <p className="mt-1 max-w-sm text-muted-foreground">{body}</p>
      {actionLabel ? (
        <Button size="lg" icon={Plus} className="mt-6" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}
