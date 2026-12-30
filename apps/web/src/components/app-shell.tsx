"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { CircleHelp, LogOut, Menu, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import Noise from "@/components/Noise";
import { useGatewayHealth } from "@/hooks/use-gateway-health";
import { useNowSeconds } from "@/hooks/use-now";
import { formatUtc } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { NAV_CHORDS, NAV_ITEMS, isActiveHref } from "@/lib/nav";
import { cn } from "@/lib/utils";
import { ROLE_LABELS, useAuth } from "./auth-provider";
import { CommandPalette } from "./command-palette";
import { ShortcutsDialog } from "./shortcuts-dialog";

export const RUNS_CHANGED_EVENT = "vayuops:runs-changed";

function useAwaitingCount(enabled: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      gateway
        .listRuns({ status: "awaiting_approval", limit: 1 })
        .then((response) => {
          if (!cancelled) setCount(response.total);
        })
        .catch(() => undefined);
    };
    load();
    const interval = window.setInterval(load, 20_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(RUNS_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(RUNS_CHANGED_EVENT, load);
    };
  }, [enabled]);
  return count;
}

function NavItems({
  pathname,
  awaitingCount,
  compact = false,
  onNavigate,
}: {
  pathname: string;
  awaitingCount: number | null;
  compact?: boolean;
  onNavigate?: () => void;
}) {
  return (
    <nav aria-label="Primary" className="flex flex-col gap-1 p-2">
      {NAV_ITEMS.map((item) => {
        const active = isActiveHref(pathname, item.href);
        const Icon = item.icon;
        const showBadge = item.href === "/queue" && awaitingCount && awaitingCount > 0;
        const link = (
          <Link
            href={item.href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            aria-label={compact ? item.label : undefined}
            className={cn(
              "relative flex h-10 items-center rounded-[2px] text-[13px] transition-colors duration-120",
              compact ? "justify-center" : "gap-2.5 px-3",
              active
                ? "bg-surface-raised text-ink before:absolute before:top-2 before:bottom-2 before:left-0 before:w-0.5 before:bg-warning"
                : "text-ink-muted hover:bg-surface-raised hover:text-ink",
            )}
          >
            <Icon className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            {compact ? null : <span className="flex-1 truncate">{item.label}</span>}
            {compact && showBadge ? (
              <span
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warning"
                aria-label={`${awaitingCount} awaiting approval`}
              />
            ) : null}
            {!compact && showBadge ? (
              <span
                className="rounded-[2px] border border-warning/35 bg-warning/10 px-1.5 py-px font-mono-data text-[11px] text-warning"
                aria-label={`${awaitingCount} awaiting approval`}
              >
                {awaitingCount}
              </span>
            ) : null}
          </Link>
        );
        if (!compact) return <div key={item.href}>{link}</div>;
        return (
          <Tooltip key={item.href}>
            <TooltipTrigger asChild>{link}</TooltipTrigger>
            <TooltipContent side="right">
              {item.label}
              {showBadge ? ` (${awaitingCount})` : ""}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}

function initialsFor(name: string | null | undefined, email: string): string {
  const source = (name || email).trim();
  const parts = source.split(/[\s.@_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function AccountPopoverButton() {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  if (!user) return null;

  return (
    <>
      <div className="mt-auto border-t border-hairline p-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-label="Account and session"
              className="mx-auto flex size-9 items-center justify-center rounded-[2px] border border-hairline bg-surface-sunken font-mono-data text-[11px] font-medium text-ink transition-colors duration-120 hover:border-hairline-strong hover:bg-surface-raised"
            >
              {initialsFor(user.name, user.email)}
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">
            {user.name ?? user.email} · {ROLE_LABELS[user.role]}
          </TooltipContent>
        </Tooltip>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xs">
          <DialogHeader>
            <DialogTitle className="text-[15px]">{user.name ?? "Workspace account"}</DialogTitle>
            <DialogDescription className="text-[12px] text-ink-muted">
              {user.email}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center justify-between border-y border-hairline py-2.5 text-[12px]">
              <span className="text-ink-muted">Role</span>
              <Badge
                variant={
                  user.role === "admin"
                    ? "warning"
                    : user.role === "operator"
                      ? "nominal"
                      : "secondary"
                }
              >
                {ROLE_LABELS[user.role]}
              </Badge>
            </div>
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-ink-muted">Workspace</span>
              <span className="text-ink">{user.workspace_name}</span>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setOpen(false);
                logout();
              }}
              className="w-full justify-center gap-2"
            >
              <LogOut className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Sign out
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SessionBoot({ message }: { message: string }) {
  return (
    <div
      className="flex h-dvh items-center justify-center bg-canvas"
      role="status"
      aria-live="polite"
    >
      <div className="w-60">
        <div className="mb-4 flex items-baseline gap-2">
          <span className="text-[15px] font-semibold text-ink">VayuOps</span>
          <span className="text-[11px] text-ink-muted">Console</span>
        </div>
        <div className="space-y-2">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </div>
        <p className="mt-4 text-[12px] text-ink-muted">{message}</p>
      </div>
    </div>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { user, status } = useAuth();

  // Act I showcase (/) and /login render full-bleed without forcing auth redirect.
  const isShowcase = pathname === "/";
  const isLogin = pathname === "/login";
  const isStandalone = isShowcase || isLogin;
  const authenticated = status === "authenticated";

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const now = useNowSeconds();
  const gatewayHealth = useGatewayHealth(authenticated && !isStandalone);
  const awaitingCount = useAwaitingCount(authenticated && !isStandalone);

  useEffect(() => {
    if (isStandalone) return;
    if (status === "anonymous") {
      const next = pathname && pathname !== "/console" ? `?next=${encodeURIComponent(pathname)}` : "";
      router.replace(`/login${next}`);
    }
  }, [isStandalone, pathname, router, status]);

  useEffect(() => {
    if (!authenticated || isStandalone) return;
    let pendingG = false;
    let gTimer: number | null = null;
    const clearG = () => {
      pendingG = false;
      if (gTimer !== null) {
        window.clearTimeout(gTimer);
        gTimer = null;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (paletteOpen || shortcutsOpen || mobileNavOpen) return;
      if (isEditableTarget(event.target)) return;

      if (pendingG) {
        const target = NAV_CHORDS[event.key.toLowerCase()];
        clearG();
        if (target) {
          event.preventDefault();
          router.push(target);
        }
        return;
      }
      if (event.key === "g") {
        pendingG = true;
        gTimer = window.setTimeout(clearG, 1200);
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        setPaletteOpen(true);
      } else if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      clearG();
    };
  }, [authenticated, isStandalone, mobileNavOpen, paletteOpen, router, shortcutsOpen]);

  if (isStandalone) {
    return (
      <>
        <Noise fps={0} opacity={0.025} fixed zIndex={1} />
        <div className="relative z-10 min-h-dvh">{children}</div>
      </>
    );
  }

  if (!authenticated || !user) {
    const message =
      status === "anonymous" ? "Redirecting to sign in…" : "Checking session…";
    return <SessionBoot message={message} />;
  }

  const gatewayLabel =
    gatewayHealth.status === "online"
      ? "Gateway online"
      : gatewayHealth.status === "offline"
        ? "Gateway offline"
        : "Checking gateway";
  const gatewayDot =
    gatewayHealth.status === "online"
      ? "bg-nominal"
      : gatewayHealth.status === "offline"
        ? "bg-critical"
        : "bg-warning";

  return (
    <>
      <Noise fps={0} opacity={0.025} fixed zIndex={1} />
      <div className="relative z-10 flex h-dvh flex-col overflow-hidden bg-canvas text-ink">
        <a
          href="#console-main"
          className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-[2px] focus:bg-surface focus:px-3 focus:py-2 focus:text-[13px] focus:text-ink"
        >
          Skip to main content
        </a>
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline bg-surface px-2 sm:gap-3 sm:px-3">
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            onClick={() => setMobileNavOpen(true)}
            aria-label="Open navigation"
          >
            <Menu className="size-4" strokeWidth={1.5} aria-hidden="true" />
          </Button>

          <Link href="/" className="flex shrink-0 items-baseline gap-2 pl-1">
            <span className="text-[14px] leading-none font-semibold tracking-[-0.01em] text-ink">
              VayuOps
            </span>
          </Link>

          <div className="hidden min-w-0 items-center gap-2 border-l border-hairline pl-3 md:flex">
            <span className="max-w-44 truncate text-[12px] text-ink-muted">
              {user.workspace_name}
            </span>
          </div>

          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden h-7 items-center gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5 text-[12px] text-ink-muted transition-colors duration-120 hover:border-hairline-strong hover:text-ink lg:flex"
            >
              <Search className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              <span>Search</span>
              <kbd className="ml-2 rounded-[2px] border border-hairline-strong px-1 font-mono-data text-[10px] text-ink-faint">
                /
              </kbd>
            </button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="lg:hidden"
              onClick={() => setPaletteOpen(true)}
              aria-label="Search sites and pages"
            >
              <Search className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>

            <button
              type="button"
              onClick={gatewayHealth.check}
              title={
                gatewayHealth.checkedAt
                  ? `Last checked ${formatUtc(gatewayHealth.checkedAt, { seconds: true })}. Click to re-check.`
                  : "Checking the gateway health endpoint."
              }
              className="hidden h-7 items-center gap-1.5 rounded-[2px] px-2 text-[12px] text-ink-muted transition-colors duration-120 hover:bg-surface-raised sm:flex"
            >
              <span className={cn("size-1.5 rounded-full", gatewayDot)} aria-hidden="true" />
              <span>{gatewayLabel}</span>
            </button>

            <span
              className="font-mono-data text-[12px] text-ink-muted tabular-nums"
              aria-label={now ? `Current time ${formatUtc(now, { seconds: true })}` : "Current UTC time"}
            >
              {now ? formatUtc(now, { seconds: true }) : "--:--:-- UTC"}
            </span>

            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
            >
              <CircleHelp className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <aside
            className="hidden w-14 shrink-0 flex-col border-r border-hairline bg-surface md:flex"
            aria-label="Sidebar"
          >
            <NavItems pathname={pathname} awaitingCount={awaitingCount} compact />
            <AccountPopoverButton />
          </aside>

          <main id="console-main" className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
            {children}
          </main>
        </div>
      </div>

      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" className="w-[260px] gap-0 p-0 sm:max-w-[260px]">
          <SheetHeader className="border-b border-hairline px-4 py-4">
            <SheetTitle className="text-[15px] font-semibold">VayuOps</SheetTitle>
            <SheetDescription className="text-[12px] text-ink-muted">
              {user.workspace_name}
            </SheetDescription>
          </SheetHeader>
          <NavItems
            pathname={pathname}
            awaitingCount={awaitingCount}
            onNavigate={() => setMobileNavOpen(false)}
          />
          <AccountPopoverButton />
        </SheetContent>
      </Sheet>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </>
  );
}
