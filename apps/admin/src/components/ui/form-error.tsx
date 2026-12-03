import { OctagonAlert } from "lucide-react";

/** Form-level problem in plain words, with an icon (never colour alone). Announced to screen readers. */
export function FormError({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-md border border-status-danger-border bg-status-danger-bg p-3 text-sm font-medium text-status-danger-fg [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0"
    >
      <OctagonAlert aria-hidden />
      {message}
    </p>
  );
}

/** Success note (green + check). */
export function FormSuccess({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p
      role="status"
      className="rounded-md border border-status-ok-border bg-status-ok-bg p-3 text-sm font-medium text-status-ok-fg"
    >
      ✓ {message}
    </p>
  );
}
