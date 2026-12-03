import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-semibold transition-colors " +
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring " +
    "disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-5 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm",
        secondary: "border border-input bg-card text-foreground hover:bg-muted shadow-sm",
        success: "bg-status-ok text-status-ok-on hover:bg-status-ok/90 shadow-sm",
        danger: "bg-status-danger text-status-danger-on hover:bg-status-danger/90 shadow-sm",
        ghost: "text-foreground hover:bg-muted",
      },
      size: {
        sm: "h-9 px-3 text-sm",
        md: "h-11 px-4 text-sm", // 44 px: comfortable touch target on phones (supervisors use phones)
        lg: "h-14 px-6 text-base",
        icon: "size-11",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  /** §5.1 "Never text alone": actions show an icon + colour + 1–3 plain words. */
  icon?: LucideIcon;
  loading?: boolean;
  asChild?: boolean;
}

export function Button({
  className,
  variant,
  size,
  icon: Icon,
  loading = false,
  asChild = false,
  children,
  disabled,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      className={cn(buttonVariants({ variant, size }), className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          {loading ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : Icon ? (
            <Icon aria-hidden />
          ) : null}
          {children}
        </>
      )}
    </Comp>
  );
}

export { buttonVariants };
