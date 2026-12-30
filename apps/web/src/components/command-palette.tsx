"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import { LogOut, MapPin, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { gateway } from "@/lib/gateway";
import { NAV_ITEMS } from "@/lib/nav";
import type { Site } from "@/lib/types";
import { useAuth } from "./auth-provider";

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const { logout } = useAuth();
  const [sites, setSites] = useState<Site[]>([]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    gateway
      .listSites(controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setSites(rows);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open]);

  const go = (href: string) => {
    onOpenChange(false);
    router.push(href);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[12dvh] max-w-xl translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to a page or site, or sign out.
        </DialogDescription>
        <Command label="Command palette" className="flex min-h-0 flex-col bg-surface text-ink">
          <div className="flex items-center gap-2 border-b border-hairline bg-surface-sunken px-3">
            <Search className="size-4 shrink-0 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
            <Command.Input
              autoFocus
              placeholder="Search pages and sites"
              className="h-11 w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-muted"
            />
          </div>
          <Command.List className="scrollbar-thin max-h-[min(440px,64dvh)] overflow-y-auto p-1.5">
            <Command.Empty className="px-3 py-8 text-center text-[13px] text-ink-muted">
              No page or site matches that search.
            </Command.Empty>

            <Command.Group
              heading="Pages"
              className="[&_[cmdk-group-heading]]:label-caps [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1"
            >
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <Command.Item
                    key={item.href}
                    value={`${item.label} ${item.description}`}
                    onSelect={() => go(item.href)}
                    className="flex cursor-pointer items-center gap-2.5 rounded-[2px] px-2 py-2 text-[13px] text-ink-muted data-[selected=true]:bg-surface-raised data-[selected=true]:text-ink"
                  >
                    <Icon className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-ink">{item.label}</span>
                      <span className="block truncate text-[11px] text-ink-muted">{item.description}</span>
                    </span>
                    <span className="font-mono-data text-[11px] text-ink-faint">g {item.key}</span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {sites.length > 0 ? (
              <Command.Group
                heading="Sites"
                className="mt-1 [&_[cmdk-group-heading]]:label-caps [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1"
              >
                {sites.map((site) => (
                  <Command.Item
                    key={site.id}
                    value={`${site.name} ${site.site_type} ${site.id}`}
                    onSelect={() => go(`/console?site=${encodeURIComponent(site.id)}`)}
                    className="flex cursor-pointer items-center gap-2.5 rounded-[2px] px-2 py-2 text-[13px] text-ink-muted data-[selected=true]:bg-surface-raised data-[selected=true]:text-ink"
                  >
                    <MapPin className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-ink">{site.name}</span>
                    <span className="font-mono-data text-[11px] text-ink-muted">
                      {site.lat.toFixed(2)}, {site.lon.toFixed(2)}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}

            <Command.Separator className="my-1 h-px bg-hairline" />
            <Command.Group
              heading="Session"
              className="[&_[cmdk-group-heading]]:label-caps [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1"
            >
              <Command.Item
                value="sign out log out session"
                onSelect={() => {
                  onOpenChange(false);
                  logout();
                }}
                className="flex cursor-pointer items-center gap-2.5 rounded-[2px] px-2 py-2 text-[13px] text-ink-muted data-[selected=true]:bg-surface-raised data-[selected=true]:text-ink"
              >
                <LogOut className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span className="text-ink">Sign out</span>
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
