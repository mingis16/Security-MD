import type { StatusKind } from "@guardops/ui-tokens";

/**
 * Full class strings (Tailwind must see them literally). Status colours are fixed (§5.1) and branding
 * can never override them.
 */
export const SOLID: Record<StatusKind, { bg: string; text: string }> = {
  ok: {
    bg: "bg-status-ok dark:bg-status-dark-ok",
    text: "text-status-ok-on dark:text-status-dark-ok-on",
  },
  warn: {
    bg: "bg-status-warn dark:bg-status-dark-warn",
    text: "text-status-warn-on dark:text-status-dark-warn-on",
  },
  danger: {
    bg: "bg-status-danger dark:bg-status-dark-danger",
    text: "text-status-danger-on dark:text-status-dark-danger-on",
  },
  idle: {
    bg: "bg-status-idle dark:bg-status-dark-idle",
    text: "text-status-idle-on dark:text-status-dark-idle-on",
  },
};

export const SOFT: Record<StatusKind, { bg: string; text: string; border: string }> = {
  ok: {
    bg: "bg-status-ok-bg dark:bg-status-dark-ok-bg",
    text: "text-status-ok-fg dark:text-status-dark-ok-fg",
    border: "border-status-ok-border dark:border-status-dark-ok-border",
  },
  warn: {
    bg: "bg-status-warn-bg dark:bg-status-dark-warn-bg",
    text: "text-status-warn-fg dark:text-status-dark-warn-fg",
    border: "border-status-warn-border dark:border-status-dark-warn-border",
  },
  danger: {
    bg: "bg-status-danger-bg dark:bg-status-dark-danger-bg",
    text: "text-status-danger-fg dark:text-status-dark-danger-fg",
    border: "border-status-danger-border dark:border-status-dark-danger-border",
  },
  idle: {
    bg: "bg-status-idle-bg dark:bg-status-dark-idle-bg",
    text: "text-status-idle-fg dark:text-status-dark-idle-fg",
    border: "border-status-idle-border dark:border-status-dark-idle-border",
  },
};
