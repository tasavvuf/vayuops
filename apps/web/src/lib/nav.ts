import { Activity, BookOpenText, Map, PlugZap, SquareCheckBig, type LucideIcon } from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  /** Short label for the icon-only rail. */
  shortLabel: string;
  description: string;
  icon: LucideIcon;
  /** Second key of the `g` navigation chord. */
  key: string;
}

export const NAV_ITEMS: NavItem[] = [
  {
    href: "/console",
    label: "Dispatch console",
    shortLabel: "Console",
    description: "Live map, weather, risk scores, and triage runs",
    icon: Map,
    key: "d",
  },
  {
    href: "/queue",
    label: "Approval queue",
    shortLabel: "Queue",
    description: "Runs waiting at the human approval gate",
    icon: SquareCheckBig,
    key: "a",
  },
  {
    href: "/sops",
    label: "SOP library",
    shortLabel: "SOPs",
    description: "Upload PDFs and compare retrieval modes",
    icon: BookOpenText,
    key: "s",
  },
  {
    href: "/observability",
    label: "Observability",
    shortLabel: "Metrics",
    description: "Latency, spend, feedback, and model comparisons",
    icon: Activity,
    key: "o",
  },
  {
    href: "/onboarding",
    label: "Onboarding",
    shortLabel: "Setup",
    description: "Add a site, upload a SOP, register a webhook",
    icon: PlugZap,
    key: "n",
  },
];

export function isActiveHref(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** `g` chord targets, including the aliases listed in the shortcuts dialog. */
export const NAV_CHORDS: Record<string, string> = {
  h: "/",
  d: "/console",
  c: "/console",
  a: "/queue",
  q: "/queue",
  s: "/sops",
  o: "/observability",
  n: "/onboarding",
};
