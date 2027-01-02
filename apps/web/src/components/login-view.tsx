"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Radar from "@/components/Radar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCssColors } from "@/hooks/use-css-colors";
import { errorMessage, gatewayBaseUrl } from "@/lib/api";
import { demoPassword } from "@/lib/demo";
import { fieldErrors, loginSchema } from "@/lib/schemas";
import { cn } from "@/lib/utils";
import { useAuth } from "./auth-provider";

const DEMO_ACCOUNTS: Array<{ role: "admin" | "operator" | "viewer"; email: string; scope: string }> = [
  {
    role: "admin",
    email: "admin@vayuops.local",
    scope: "Webhook endpoints, budgets, users, and seed actions",
  },
  {
    role: "operator",
    email: "operator@vayuops.local",
    scope: "Create sites, ingest data, upload SOPs, run triage, and decide approvals",
  },
  {
    role: "viewer",
    email: "viewer@vayuops.local",
    scope: "Read-only access to the map, queue, SOPs, and observability",
  },
];

const ROLE_BADGE: Record<string, "warning" | "nominal" | "secondary"> = {
  admin: "warning",
  operator: "nominal",
  viewer: "secondary",
};

function safeNextPath(): string {
  const next = new URLSearchParams(window.location.search).get("next");
  if (next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login")) {
    return next;
  }
  return "/console";
}

export function LoginView() {
  const router = useRouter();
  const { login, status, bootstrapError } = useAuth();
  const colors = useCssColors("--nominal", "--canvas");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [quickRole, setQuickRole] = useState<string | null>(null);
  const sharedDemoPassword = demoPassword();

  useEffect(() => {
    if (status === "authenticated") router.replace(safeNextPath());
  }, [router, status]);

  async function attemptLogin(nextEmail: string, nextPassword: string, quick: string | null = null) {
    if (submitting) return;
    const parsed = loginSchema.safeParse({ email: nextEmail, password: nextPassword });
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error));
      setFormError(null);
      setQuickRole(null);
      return;
    }
    setEmail(parsed.data.email);
    setPassword(parsed.data.password);
    setErrors({});
    setFormError(null);
    setSubmitting(true);
    setQuickRole(quick);
    try {
      await login(parsed.data.email, parsed.data.password);
      router.replace(safeNextPath());
    } catch (error) {
      setFormError(errorMessage(error));
      setSubmitting(false);
      setQuickRole(null);
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await attemptLogin(email, password);
  }

  return (
    <div className="min-h-dvh bg-canvas lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
      <section
        aria-label="VayuOps overview"
        className="relative h-48 overflow-hidden border-b border-hairline bg-surface sm:h-60 lg:h-auto lg:min-h-dvh lg:border-r lg:border-b-0"
      >
        <div className="absolute inset-0" aria-hidden="true">
          {colors && colors["--nominal"] ? (
            <Radar
              color={colors["--nominal"]}
              backgroundColor="transparent"
              mode="sweep"
              speed={0.45}
              trail={0.26}
              scale={0.86}
              ringCount={6}
              spokeCount={12}
              targets={6}
              clutter={0.18}
              glow={0.3}
              brightness={0.9}
              gridOpacity={0.8}
              lineWidth={1}
              grain={0.015}
              opacity={0.9}
              mouseInteraction={false}
              dpr={1.5}
            />
          ) : null}
        </div>
        <div className="pointer-events-none relative z-10 flex h-full flex-col justify-between p-4 sm:p-6">
          <div className="flex items-center gap-2">
            <span className="rounded-[2px] border border-hairline bg-surface px-2 py-1 text-[15px] leading-none font-semibold text-ink">
              VayuOps
            </span>
            <span className="label-caps rounded-[2px] border border-hairline bg-surface px-2 py-1">
              Dispatch console
            </span>
          </div>
          <div className="hidden max-w-sm rounded-[4px] border border-hairline bg-surface p-4 sm:block">
            <p className="label-caps">Weather and satellite disruption operations</p>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
              Read site risk, check SOP evidence, and approve outward actions before any
              webhook leaves the gateway.
            </p>
          </div>
        </div>
      </section>

      <section className="flex flex-col justify-center px-5 py-8 sm:px-8 lg:min-h-dvh lg:px-12">
        <div className="mx-auto w-full max-w-sm">
          <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">Sign in</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
            Use a workspace account seeded in the gateway. Sessions expire after 12 hours.
          </p>

          {bootstrapError ? (
            <div
              role="alert"
              className="mt-5 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2.5 text-[12px] leading-relaxed text-critical-ink"
            >
              Session check failed: {bootstrapError}
            </div>
          ) : null}

          <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="login-email" className="text-[12px] text-ink-muted">
                Work email
              </Label>
              <Input
                id="login-email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="username"
                placeholder="operator@vayuops.local"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                aria-invalid={Boolean(errors.email)}
                aria-describedby={errors.email ? "login-email-error" : undefined}
                className={cn("h-10 bg-surface-sunken", errors.email && "border-critical/60")}
              />
              {errors.email ? (
                <p id="login-email-error" className="text-[12px] text-critical-ink">
                  {errors.email}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="login-password" className="text-[12px] text-ink-muted">
                Password
              </Label>
              <Input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={Boolean(errors.password)}
                aria-describedby={errors.password ? "login-password-error" : undefined}
                className={cn("h-10 bg-surface-sunken", errors.password && "border-critical/60")}
              />
              {errors.password ? (
                <p id="login-password-error" className="text-[12px] text-critical-ink">
                  {errors.password}
                </p>
              ) : null}
            </div>

            {formError ? (
              <div
                role="alert"
                className="rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2.5 text-[12px] leading-relaxed text-critical-ink"
              >
                {formError}
              </div>
            ) : null}

            <Button type="submit" size="lg" className="h-11 w-full" disabled={submitting}>
              {submitting ? "Signing in…" : "Sign in"}
            </Button>
          </form>

          <section
            aria-label="Demo accounts"
            className="mt-8 rounded-[4px] border border-hairline bg-surface p-4"
          >
            <h2 className="label-caps">Demo accounts</h2>
            {sharedDemoPassword ? (
              <div className="mt-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5 py-2">
                  <span className="text-[12px] text-ink-muted">Shared password</span>
                  <code className="font-mono-data text-[12px] text-ink">{sharedDemoPassword}</code>
                </div>
                <p className="text-[12px] leading-relaxed text-ink-muted">
                  Public demo workspace. Use a button below or type the password by hand. Do not
                  store private data in this workspace.
                </p>
              </div>
            ) : null}
            <ul className="mt-3 divide-y divide-hairline border-y border-hairline">
              {DEMO_ACCOUNTS.map((account) => (
                <li key={account.email} className="py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={ROLE_BADGE[account.role]}>{account.role}</Badge>
                    <span className="font-mono-data text-[12px] text-ink">{account.email}</span>
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">{account.scope}</p>
                  {sharedDemoPassword ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-2 h-8"
                      disabled={submitting}
                      onClick={() => void attemptLogin(account.email, sharedDemoPassword, account.role)}
                    >
                      {quickRole === account.role ? "Signing in…" : `Sign in as ${account.role}`}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {sharedDemoPassword ? (
              <p className="mt-3 text-[12px] leading-relaxed text-ink-muted">
                Demo accounts share the public password shown above. Sessions expire after 12 hours.
              </p>
            ) : (
              <p className="mt-3 text-[12px] leading-relaxed text-ink-muted">
                Passwords are set when the gateway is seeded
                (<span className="font-mono-data text-[11px]">pnpm --filter @vayuops/gateway seed</span>{" "}
                or <span className="font-mono-data text-[11px]">DEV_SEED_PASSWORD</span>) and are
                never committed or shown here.
              </p>
            )}
          </section>

          <p className="mt-4 font-mono-data text-[11px] break-all text-ink-faint">
            Gateway {gatewayBaseUrl()}
          </p>
        </div>
      </section>
    </div>
  );
}
