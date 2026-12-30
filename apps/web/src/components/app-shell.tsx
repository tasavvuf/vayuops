"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { CircleHelp, LogOut, Menu, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
                ? "bg-surface-raised text-ink before:absolute before:top-1.5 before:bottom-1.5 before:left-0 before:w-0.5 before:bg-warning"
                : "text-ink-muted hover:bg-surface-raised hover:text-ink",
            )}
          >
            <Icon className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            {compact ? null : <span className="flex-1 truncate">{item.label}</span>}
            {!compact && item.href === "/queue" && awaitingCount ? (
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
            <TooltipContent side="right">{item.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}

function UserBlock({ compact = false }: { compact?: boolean }) {
  const { user, logout } = useAuth();
  if (!user) return null;
  return (
    <div className={cn("mt-auto border-t border-hairline", compact ? "p-2" : "p-3")}>
      {compact ? null : (
        <div className="mb-2 min-w-0">
          <div className="truncate text-[13px] text-ink">{user.name ?? user.email}</div>
          <div className="truncate text-[11px] text-ink-muted">{user.email}</div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <Badge
              variant={user.role === "admin" ? "warning" : user.role === "operator" ? "nominal" : "secondary"}
            >
              {ROLE_LABELS[user.role]}
            </Badge>
            <span className="font-mono-data text-[11px] text-ink-muted">/{user.workspace_slug}</span>
          </div>
        </div>
      )}
      {compact ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={logout}
              aria-label="Sign out"
              className="mx-auto flex text-ink-muted"
            >
              <LogOut className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Sign out</TooltipContent>
        </Tooltip>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          onClick={logout}
          className="w-full justify-start gap-2 px-2 text-ink-muted"
        >
          <LogOut className="size-4" strokeWidth={1.5} aria-hidden="true" />
          Sign out
        </Button>
      )}
    </div>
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
          <span className="label-caps">Console</span>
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
  const isLogin = pathname === "/login";
  const authenticated = status === "authenticated";

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const now = useNowSeconds();
  const gatewayHealth = useGatewayHealth(authenticated && !isLogin);
  const awaitingCount = useAwaitingCount(authenticated && !isLogin);

  useEffect(() => {
    if (isLogin) return;
    if (status === "anonymous") {
      const next = pathname && pathname !== "/" ? `?next=${encodeURIComponent(pathname)}` : "";
      router.replace(`/login${next}`);
    }
  }, [isLogin, pathname, router, status]);

  useEffect(() => {
    if (!authenticated || isLogin) return;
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
  }, [authenticated, isLogin, mobileNavOpen, paletteOpen, router, shortcutsOpen]);

  if (isLogin) return <>{children}</>;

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
        : "Gateway checking";
  const gatewayDot =
    gatewayHealth.status === "online"
      ? "bg-nominal"
      : gatewayHealth.status === "offline"
        ? "bg-critical"
        : "bg-warning";

  return (
    <>
      <Noise fps={0} opacity={0.022} fixed zIndex={1} />
      <div className="relative z-10 flex h-dvh flex-col overflow-hidden bg-canvas text-ink">
        <a
          href="#console-main"
          className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-[2px] focus:bg-surface focus:px-3 focus:py-2 focus:text-[13px] focus:text-ink"
        >
          Skip to main content
        </a>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-hairline bg-surface px-2 sm:gap-3 sm:px-3 md:px-4">
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            onClick={() => setMobileNavOpen(true)}
            aria-label="Open navigation"
          >
            <Menu className="size-4" strokeWidth={1.5} aria-hidden="true" />
          </Button>

          <Link href="/" className="flex shrink-0 items-baseline gap-2">
            <span className="text-[15px] leading-none font-semibold tracking-[0.01em] text-ink">
              VayuOps
            </span>
            <span className="label-caps hidden sm:inline">Dispatch console</span>
          </Link>

          <div className="hidden min-w-0 items-center gap-2 border-l border-hairline pl-3 md:flex">
            <span className="label-caps shrink-0">Workspace</span>
            <span className="max-w-40 truncate text-[13px] text-ink">{user.workspace_name}</span>
            <span className="font-mono-data text-[11px] text-ink-muted">/{user.workspace_slug}</span>
          </div>

          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden h-8 items-center gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5 text-[12px] text-ink-muted transition-colors duration-120 hover:border-hairline-strong hover:text-ink lg:flex"
            >
              <Search className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              <span>Search sites and pages</span>
              <kbd className="ml-2 rounded-[2px] border border-hairline-strong px-1 font-mono-data text-[11px] text-ink-muted">
                /
              </kbd>
            </button>
            <Button
              variant="ghost"
              size="icon"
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
              className="hidden h-8 items-center gap-1.5 rounded-[2px] px-1.5 text-ink-muted transition-colors duration-120 hover:bg-surface-raised sm:flex"
            >
              <span className={cn("size-1.5 rounded-full", gatewayDot)} aria-hidden="true" />
              <span className="font-mono-data text-[11px] tracking-[0.04em] uppercase">
                {gatewayLabel}
              </span>
            </button>

            <span
              className="font-mono-data text-[12px] text-ink-muted tabular-nums"
              aria-label={now ? `Current time ${formatUtc(now, { seconds: true })}` : "Current UTC time"}
            >
              {now ? formatUtc(now, { seconds: true }) : "--:--:-- UTC"}
            </span>

            <Button
              variant="ghost"
              size="icon"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
            >
              <CircleHelp className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <aside
            className="hidden w-14 shrink-0 flex-col border-r border-hairline bg-surface md:flex lg:w-[220px]"
            aria-label="Sidebar"
          >
            <div className="hidden lg:block">
              <NavItems pathname={pathname} awaitingCount={awaitingCount} />
            </div>
            <div className="lg:hidden">
              <NavItems pathname={pathname} awaitingCount={awaitingCount} compact />
            </div>
            <div className="hidden lg:block">
              <UserBlock />
            </div>
            <div className="lg:hidden">
              <UserBlock compact />
            </div>
          </aside>

          <main id="console-main" className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
            {children}
          </main>
        </div>
      </div>

      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" className="w-[280px] gap-0 p-0 sm:max-w-[280px]">
          <SheetHeader className="border-b border-hairline px-4 py-4">
            <SheetTitle className="text-[15px] font-semibold">VayuOps</SheetTitle>
            <SheetDescription className="text-[12px] text-ink-muted">
              {user.workspace_name} · /{user.workspace_slug}
            </SheetDescription>
          </SheetHeader>
          <NavItems
            pathname={pathname}
            awaitingCount={awaitingCount}
            onNavigate={() => setMobileNavOpen(false)}
          />
          <UserBlock />
        </SheetContent>
      </Sheet>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </>
  );
}
