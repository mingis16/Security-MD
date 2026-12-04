import { cn } from "@/lib/utils";

/** Placeholder with the final element's size, so content never shifts the layout when it loads (§5.1). */
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div aria-hidden className={cn("animate-pulse rounded-md bg-muted", className)} {...props} />
  );
}
