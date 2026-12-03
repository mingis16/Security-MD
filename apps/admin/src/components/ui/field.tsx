"use client";

import { CircleAlert, CircleHelp } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "@/lib/utils";

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "h-11 w-full rounded-md border border-input bg-card px-3 text-base shadow-xs",
        "placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
        "aria-invalid:border-status-danger-border aria-invalid:outline-status-danger",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/** The "?" next to a term that might confuse (§5.3). Works with mouse, keyboard and touch. */
export function HelpTip({ text, label = "?" }: { text: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className="relative inline-flex">
      <button
        type="button"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onBlur={() => setOpen(false)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <CircleHelp aria-hidden />
      </button>
      {open ? (
        <span
          role="tooltip"
          id={id}
          className="absolute left-1/2 top-full z-20 mt-1 w-64 -translate-x-1/2 rounded-md border bg-card p-3 text-sm font-normal shadow-lg"
        >
          {text}
        </span>
      ) : null}
    </span>
  );
}

export interface FieldProps {
  label: string;
  hint?: string;
  help?: string;
  error?: string;
  children: (ids: {
    inputId: string;
    describedBy: string | undefined;
    invalid: boolean;
  }) => React.ReactNode;
  className?: string;
}

/** Label + input + hint + plain-words inline error (§5.3). */
export function Field({ label, hint, help, error, children, className }: FieldProps) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const describedBy = [hint && hintId, error && errorId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <div className="flex items-center gap-1">
        <label htmlFor={inputId} className="text-sm font-semibold">
          {label}
        </label>
        {help ? <HelpTip text={help} /> : null}
      </div>
      {children({ inputId, describedBy, invalid: Boolean(error) })}
      {hint && !error ? (
        <p id={hintId} className="text-sm text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p
          id={errorId}
          className="flex items-center gap-1.5 text-sm font-medium text-status-danger-fg [&_svg]:size-4"
        >
          <CircleAlert aria-hidden />
          {error}
        </p>
      ) : null}
    </div>
  );
}
