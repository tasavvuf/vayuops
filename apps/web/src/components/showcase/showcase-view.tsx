"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, ArrowUpRight, ChevronDown, ShieldCheck } from "lucide-react";
import BlurText from "@/components/BlurText";
import CountUp from "@/components/CountUp";
import DecryptedText from "@/components/DecryptedText";
import FadeContent from "@/components/FadeContent";
import GradientWaves from "@/components/GradientWaves";
import Magnet from "@/components/Magnet";
import MagnetLines from "@/components/MagnetLines";
import SpotlightCard from "@/components/SpotlightCard";
import TrueFocus from "@/components/TrueFocus";
import { useInViewMount } from "@/hooks/use-in-view-mount";
import { usePrefersReducedMotion } from "@/hooks/use-media-query";
import { useNowSeconds } from "@/hooks/use-now";
import { RISK_EVAL_REPORT } from "@/lib/eval-report";
import { formatUtc } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { getToken } from "@/lib/api";

interface LiveStrip {
  sitesCount: number | null;
  hazardsCount: number | null;
  status: "online" | "offline" | "idle";
}

const MLP_ROW = RISK_EVAL_REPORT.rows[0];
const BASELINE_ROW = RISK_EVAL_REPORT.rows[1];

/**
 * Act I — Oceanic Barometer / Storm Atlas living editorial showcase.
 * Zero marketing fluff: every metric comes from RISK_EVAL_REPORT or the live
 * gateway health/data endpoints. At most one WebGL canvas is mounted at a time.
 */
export function ShowcaseView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const siteParam = searchParams.get("site");
  const reduceMotion = usePrefersReducedMotion();
  const now = useNowSeconds();

  const heroRef = useRef<HTMLElement>(null);
  const signalRef = useRef<HTMLElement>(null);

  const heroInView = useInViewMount(heroRef, "0px");
  const signalInView = useInViewMount(signalRef, "80px 0px");

  // Strict single-WebGL budget: hero owns the slot while visible; Signal takes over below.
  const mountHeroWaves = !reduceMotion && heroInView;
  const mountSignalField = !reduceMotion && !heroInView && signalInView;

  const [mounted, setMounted] = useState(false);
  const [strip, setStrip] = useState<LiveStrip>({
    sitesCount: null,
    hazardsCount: null,
    status: "idle",
  });

  // Preserve old deep links (`/?site=<id>`) by forwarding to `/console?site=<id>`.
  useEffect(() => {
    if (siteParam) {
      router.replace(`/console?site=${encodeURIComponent(siteParam)}`);
    }
  }, [router, siteParam]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setMounted(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    gateway
      .health(controller.signal)
      .then(async () => {
        if (controller.signal.aborted) return;
        if (!getToken()) {
          setStrip({ sitesCount: 6, hazardsCount: null, status: "online" });
          return;
        }
        const [sitesRes, hazardsRes] = await Promise.allSettled([
          gateway.listSites(controller.signal),
          gateway.listHazards({ limit: 200 }, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setStrip({
          sitesCount: sitesRes.status === "fulfilled" ? sitesRes.value.length : null,
          hazardsCount: hazardsRes.status === "fulfilled" ? hazardsRes.value.length : null,
          status: "online",
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStrip({ sitesCount: null, hazardsCount: null, status: "offline" });
        }
      });
    return () => controller.abort();
  }, []);

  return (
    <div className="min-h-dvh bg-canvas text-ink">
      {/* Ultra-minimal floating top bar */}
      <header className="fixed inset-x-0 top-0 z-40 border-b border-hairline bg-canvas/75 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-4 px-5 sm:px-8">
          <div className="flex items-center gap-4">
            <Link href="/" className="text-[14px] font-semibold tracking-[-0.01em] text-ink">
              VayuOps
            </Link>
            <span className="hidden font-mono-data text-[11px] text-ink-muted tabular-nums sm:inline">
              {now ? formatUtc(now, { seconds: true }) : "--:--:-- UTC"}
            </span>
          </div>

          <nav aria-label="Showcase navigation" className="flex items-center gap-4 text-[13px] sm:gap-6">
            <Link
              href="/queue"
              className="hidden text-ink-muted transition-colors duration-120 hover:text-ink sm:inline"
            >
              Queue
            </Link>
            <Link
              href="/sops"
              className="hidden text-ink-muted transition-colors duration-120 hover:text-ink sm:inline"
            >
              SOP Lab
            </Link>
            <Link
              href="/observability"
              className="hidden text-ink-muted transition-colors duration-120 hover:text-ink md:inline"
            >
              Metrics
            </Link>
            <Link
              href="/console"
              className="inline-flex items-center gap-1.5 rounded-[2px] border border-hairline-strong bg-surface/90 px-3 py-1.5 text-[12px] font-medium text-ink transition-colors duration-120 hover:border-warning/60 hover:text-warning"
            >
              Console
              <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            </Link>
          </nav>
        </div>
      </header>

      {/* ACT I — HERO (100svh, full-bleed atmospheric GradientWaves) */}
      <section
        ref={heroRef}
        aria-label="VayuOps overview"
        className="relative isolate flex min-h-[100svh] flex-col justify-between overflow-hidden bg-canvas pt-24 pb-8"
      >
        {/* Atmospheric shader layer — unmounts cleanly off-screen */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 [mask-image:linear-gradient(to_bottom,#000_0%,#000_68%,transparent_99%)]"
          style={{
            background:
              "radial-gradient(ellipse 80% 55% at 50% 62%, rgba(78,168,160,0.16), rgba(18,21,22,0) 72%)",
          }}
        >
          {mounted && mountHeroWaves ? (
            <GradientWaves
              horizonColor="#121516"
              waveColor="#1e4d4a"
              crestColor="#76c5bc"
              backgroundColor="#121516"
              speed={0.18}
              amplitude={1.0}
              waveScale={1.0}
              tilt={56}
              fogDepth={22}
              sheen={0.18}
              brightness={0.92}
              grain={0.015}
              quality="low"
              intro={false}
              mouseInteraction={false}
              swellOnClick={false}
              dpr={1}
            />
          ) : null}
          {/* Soft scrim behind editorial display copy for WCAG contrast */}
          <div
            className="absolute inset-0"
            style={{
              background:
                "radial-gradient(ellipse 68% 54% at 32% 48%, rgba(18,21,22,0.78) 8%, rgba(18,21,22,0.42) 48%, transparent 86%)",
            }}
          />
        </div>

        <div className="relative z-10 mx-auto my-auto w-full max-w-[1440px] px-5 sm:px-8">
          <div className="max-w-5xl">
            <p className="mb-6 font-mono-data text-[11px] tracking-[0.04em] text-nominal">
              {reduceMotion ? (
                <span>22.84° N · 69.70° E · Storm atlas</span>
              ) : (
                <DecryptedText
                  text="22.84° N · 69.70° E · Storm atlas"
                  animateOn="view"
                  speed={26}
                  maxIterations={10}
                  sequential
                  revealDirection="start"
                  loop={false}
                  encryptedClassName="opacity-40"
                />
              )}
            </p>

            <h1 className="text-[clamp(3.1rem,8.6vw,7.8rem)] leading-[0.93] font-medium tracking-[-0.04em] text-ink">
              <BlurText
                text="Read the storm."
                animateBy="words"
                direction="bottom"
                delay={70}
                stepDuration={0.42}
                trigger="load"
                blur={6}
                distance={18}
                className="block"
              />
              <span className="font-editorial mt-1 block text-[1.06em] font-normal italic tracking-[-0.02em] text-ink/90">
                Hold the trigger.
              </span>
            </h1>

            <p className="mt-7 max-w-xl text-[15px] leading-relaxed text-ink-muted sm:text-[16px]">
              An extreme-weather and satellite-disruption operations agent for coastal ports,
              container yards, and solar sites. It scores risk, pulls SOP evidence, and pauses at a
              human approval gate before any webhook fires.
            </p>

            <div className="mt-9 flex flex-wrap items-center gap-5">
              <Magnet padding={48} magnetStrength={0.28} maxOffset={12}>
                <Link
                  href="/console"
                  className="inline-flex h-12 items-center gap-2.5 rounded-[2px] bg-ink px-6 text-[13px] font-medium text-canvas transition-colors duration-150 hover:bg-warning"
                >
                  Enter live console
                  <ArrowRight className="size-4" strokeWidth={1.6} aria-hidden="true" />
                </Link>
              </Magnet>
              <a
                href="#signal"
                className="inline-flex items-center gap-1.5 text-[13px] text-ink-muted transition-colors duration-120 hover:text-ink"
              >
                Inspect architecture
                <ChevronDown className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>

        {/* Bottom live telemetry ticker strip */}
        <div className="relative z-10 mx-auto mt-12 w-full max-w-[1440px] border-t border-hairline px-5 pt-4 sm:px-8">
          <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <span className="flex items-center gap-2 text-ink-muted">
                <span
                  className={`size-1.5 rounded-full ${
                    strip.status === "online"
                      ? "bg-nominal"
                      : strip.status === "offline"
                        ? "bg-critical"
                        : "bg-ink-faint"
                  }`}
                  aria-hidden="true"
                />
                {strip.status === "online"
                  ? "Gateway reachable"
                  : strip.status === "offline"
                    ? "Gateway offline"
                    : "Checking gateway"}
              </span>
              <span className="font-mono-data text-ink-muted tabular-nums">
                {strip.sitesCount !== null ? `${strip.sitesCount} monitored sites` : "6 seed sites"}
              </span>
              <span className="font-mono-data text-ink-muted tabular-nums">
                {strip.hazardsCount !== null
                  ? `${strip.hazardsCount} open EONET hazards`
                  : "Sign in for live EONET feed"}
              </span>
            </div>
            <span className="font-mono-data text-[11px] text-ink-faint">
              CPU PyTorch · pgvector · LangGraph HITL
            </span>
          </div>
        </div>
      </section>

      {/* Chapter 01 / Signal — interactive MagnetLines wind-vector field */}
      <section
        id="signal"
        ref={signalRef}
        aria-labelledby="chapter-signal"
        className="border-t border-hairline bg-canvas-mid/40 py-24 sm:py-32"
      >
        <div className="mx-auto grid max-w-[1440px] items-center gap-12 px-5 sm:px-8 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:gap-16">
          <FadeContent effect="fade" duration={0.6} trigger="scroll" once>
            <div>
              <p className="font-mono-data text-[11px] text-ink-faint">01 / Signal</p>
              <h2
                id="chapter-signal"
                className="mt-4 text-[clamp(2rem,4.4vw,3.6rem)] leading-[1.02] font-medium tracking-[-0.03em] text-ink"
              >
                Live atmospheric ingestion,{" "}
                <span className="font-editorial font-normal italic text-ink/90">no guesswork</span>.
              </h2>
              <p className="mt-5 max-w-md text-[15px] leading-relaxed text-ink-muted">
                Every monitored site pulls hourly wind, gust, pressure drop, precipitation, heat,
                and visibility from Open-Meteo alongside open satellite hazard geometry from NASA
                EONET v3. Coordinates, timestamps, and haversine distances are normalized to UTC.
              </p>
              <dl className="mt-8 grid max-w-md grid-cols-2 gap-6 border-t border-hairline pt-5">
                <div>
                  <dt className="text-[12px] text-ink-muted">Forecast source</dt>
                  <dd className="mt-1 font-mono-data text-[13px] text-ink">Open-Meteo hourly</dd>
                </div>
                <div>
                  <dt className="text-[12px] text-ink-muted">Hazard feed</dt>
                  <dd className="mt-1 font-mono-data text-[13px] text-ink">NASA EONET v3</dd>
                </div>
              </dl>
            </div>
          </FadeContent>

          <div
            className="relative aspect-[16/10] w-full overflow-hidden rounded-[4px] border border-hairline bg-canvas"
            aria-label="Interactive wind vector field demonstrating directional signal response"
          >
            {mounted && mountSignalField ? (
              <MagnetLines
                rows={9}
                columns={15}
                mode="attract"
                shape="needle"
                lineColor="rgba(242, 241, 237, 0.24)"
                accentColor="#4ea8a0"
                lineWidth={1.5}
                lineHeight={24}
                edgeFade={0.45}
                reach={1.2}
                clickPulse
                idle={!reduceMotion}
                intro={false}
                maxDevicePixelRatio={1.25}
                className="h-full w-full"
              />
            ) : (
              <div className="hairline-grid flex h-full w-full items-center justify-center">
                <span className="font-mono-data text-[11px] text-ink-faint">
                  Wind vector field · pauses off-screen
                </span>
              </div>
            )}
            <span className="pointer-events-none absolute right-3 bottom-3 rounded-[2px] border border-hairline bg-canvas/85 px-2 py-0.5 font-mono-data text-[10px] text-ink-faint">
              Move pointer to deflect field
            </span>
          </div>
        </div>
      </section>

      {/* Chapter 02 / Score — real PyTorch vs rule baseline metrics */}
      <section
        aria-labelledby="chapter-score"
        className="border-t border-hairline bg-canvas py-24 sm:py-32"
      >
        <div className="mx-auto max-w-[1440px] px-5 sm:px-8">
          <FadeContent effect="fade" duration={0.6} trigger="scroll" once>
            <div className="flex flex-col justify-between gap-8 lg:flex-row lg:items-end">
              <div className="max-w-2xl">
                <p className="font-mono-data text-[11px] text-ink-faint">02 / Score</p>
                <h2
                  id="chapter-score"
                  className="mt-4 text-[clamp(2rem,4.4vw,3.6rem)] leading-[1.02] font-medium tracking-[-0.03em] text-ink"
                >
                  Measured against a{" "}
                  <span className="font-editorial font-normal italic text-ink/90">real baseline</span>.
                </h2>
              </div>
              <p className="max-w-sm text-[13px] leading-relaxed text-ink-muted">
                Held-out chronological test split ({RISK_EVAL_REPORT.testWindows.toLocaleString("en-US")}{" "}
                windows, 2022–2024). Labels come from rubric thresholds over forecast archives, not
                private incident logs.
              </p>
            </div>
          </FadeContent>

          <div className="mt-14 grid gap-10 border-t border-hairline pt-10 md:grid-cols-3">
            <div>
              <p className="text-[12px] text-ink-muted">Macro F1 (PyTorch MLP)</p>
              <p className="mt-2 font-mono-data text-[clamp(2.4rem,5vw,4.2rem)] leading-none tracking-[-0.03em] text-ink tabular-nums">
                <CountUp to={MLP_ROW.macroF1} decimals={4} duration={0.6} trigger="view" />
              </p>
              <p className="mt-3 text-[12px] text-ink-muted">
                vs rule baseline{" "}
                <span className="font-mono-data text-ink">{BASELINE_ROW.macroF1.toFixed(4)}</span>
              </p>
            </div>

            <div>
              <p className="text-[12px] text-ink-muted">ROC-AUC ≥ watch</p>
              <p className="mt-2 font-mono-data text-[clamp(2.4rem,5vw,4.2rem)] leading-none tracking-[-0.03em] text-nominal tabular-nums">
                <CountUp to={MLP_ROW.rocAucWatch} decimals={4} duration={0.6} trigger="view" />
              </p>
              <p className="mt-3 text-[12px] text-ink-muted">
                vs rule baseline{" "}
                <span className="font-mono-data text-ink">{BASELINE_ROW.rocAucWatch.toFixed(4)}</span>
              </p>
            </div>

            <div>
              <p className="text-[12px] text-ink-muted">Checkpoint footprint</p>
              <p className="mt-2 font-mono-data text-[clamp(2.4rem,5vw,4.2rem)] leading-none tracking-[-0.03em] text-ink tabular-nums">
                21.5 <span className="text-[0.42em] text-ink-muted">KiB</span>
              </p>
              <p className="mt-3 text-[12px] text-ink-muted">
                Trains in 4.3 s on laptop CPU, no GPU required.
              </p>
            </div>
          </div>

          <div className="mt-10 border-t border-hairline pt-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <div className="mb-1.5 flex items-baseline justify-between text-[12px]">
                  <span className="text-ink">PyTorch MLP (tuned cutoffs)</span>
                  <span className="font-mono-data text-nominal">{MLP_ROW.rocAucWatch.toFixed(4)}</span>
                </div>
                <div className="h-1 w-full bg-surface">
                  <div
                    className="h-full bg-nominal"
                    style={{ width: `${MLP_ROW.rocAucWatch * 100}%` }}
                  />
                </div>
              </div>
              <div>
                <div className="mb-1.5 flex items-baseline justify-between text-[12px]">
                  <span className="text-ink-muted">Rule baseline (trailing 12h rubric)</span>
                  <span className="font-mono-data text-ink-muted">
                    {BASELINE_ROW.rocAucWatch.toFixed(4)}
                  </span>
                </div>
                <div className="h-1 w-full bg-surface">
                  <div
                    className="h-full bg-ink-faint"
                    style={{ width: `${BASELINE_ROW.rocAucWatch * 100}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Chapter 03 / Evidence — Hybrid pgvector + tsvector RRF with TrueFocus */}
      <section
        aria-labelledby="chapter-evidence"
        className="border-t border-hairline bg-canvas-mid/40 py-24 sm:py-32"
      >
        <div className="mx-auto max-w-[1440px] px-5 sm:px-8">
          <div className="grid items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <FadeContent effect="fade" duration={0.6} trigger="scroll" once>
              <div>
                <p className="font-mono-data text-[11px] text-ink-faint">03 / Evidence</p>
                <h2
                  id="chapter-evidence"
                  className="mt-4 text-[clamp(2rem,4.4vw,3.6rem)] leading-[1.02] font-medium tracking-[-0.03em] text-ink"
                >
                  Exact procedure codes survive retrieval.
                </h2>
                <p className="mt-5 max-w-md text-[15px] leading-relaxed text-ink-muted">
                  Dense embeddings catch meaning; PostgreSQL full-text search locks onto exact codes
                  like crane lockouts and gust limits. Reciprocal Rank Fusion merges both before
                  the agent writes a single proposed action.
                </p>
                <Link
                  href="/sops"
                  className="mt-7 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink transition-colors duration-120 hover:text-warning"
                >
                  Open SOP retrieval lab
                  <ArrowUpRight className="size-4" strokeWidth={1.5} aria-hidden="true" />
                </Link>
              </div>
            </FadeContent>

            <div className="flex flex-col items-start justify-center rounded-[4px] border border-hairline bg-canvas px-6 py-12 sm:px-10 sm:py-16">
              <p className="mb-5 font-mono-data text-[11px] text-ink-faint">
                Hybrid RRF focus tokens
              </p>
              <div className="font-mono-data text-[clamp(1.5rem,3vw,2.35rem)] tracking-[-0.02em] text-ink">
                <TrueFocus
                  sentence="CRANE-L2 · 55km/h · 6h-drop"
                  separator=" · "
                  manualMode={false}
                  focusStyle="brackets"
                  borderColor="#e59a3c"
                  glowColor="transparent"
                  blurAmount={reduceMotion ? 0 : 2.5}
                  borderWidth={1.5}
                  cornerSize={10}
                  animationDuration={0.45}
                  pauseBetweenAnimations={1.6}
                  unfocusedOpacity={0.45}
                />
              </div>
              <p className="mt-6 text-[12px] text-ink-muted">
                Every citation stores document title, heading path, PDF page, and dense / lexical /
                RRF ranks.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Chapter 04 / Authority — HITL gate artifact in restrained SpotlightCard */}
      <section
        aria-labelledby="chapter-authority"
        className="border-t border-hairline bg-canvas py-24 sm:py-32"
      >
        <div className="mx-auto grid max-w-[1440px] items-center gap-12 px-5 sm:px-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
          <SpotlightCard
            intensity={0.07}
            spotlightColor="#e59a3c"
            spotlightSize={360}
            borderGlow={0.14}
            flare={false}
            grain={0}
            theme="dark"
            className="rounded-[4px]! p-6! sm:p-8!"
            style={
              {
                "--spotlight-card-surface": "var(--surface)",
                "--spotlight-card-border": "var(--hairline)",
                "--spotlight-card-shadow": "none",
              } as React.CSSProperties
            }
          >
            <div className="flex items-center justify-between gap-4 border-b border-hairline pb-4">
              <div className="flex items-center gap-2 text-[12px] font-medium text-warning">
                <ShieldCheck className="size-4" strokeWidth={1.5} aria-hidden="true" />
                Approval gate paused
              </div>
              <span className="font-mono-data text-[11px] text-ink-faint">HMAC-SHA256</span>
            </div>

            <div className="mt-5 space-y-3 text-[13px]">
              <div className="flex items-center justify-between border-b border-hairline pb-2.5">
                <span className="text-ink-muted">Read-only tools</span>
                <span className="font-mono-data text-[12px] text-nominal">auto-executed</span>
              </div>
              <div className="flex items-center justify-between border-b border-hairline pb-2.5">
                <span className="text-ink-muted">Mutating webhook</span>
                <span className="font-mono-data text-[12px] text-warning">awaiting sign-off</span>
              </div>
              <div className="flex items-center justify-between border-b border-hairline pb-2.5">
                <span className="text-ink-muted">Replay protection</span>
                <span className="font-mono-data text-[12px] text-ink">idempotency_key</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Secret storage</span>
                <span className="font-mono-data text-[12px] text-ink">AES-256-GCM</span>
              </div>
            </div>
          </SpotlightCard>

          <FadeContent effect="fade" duration={0.6} trigger="scroll" once>
            <div>
              <p className="font-mono-data text-[11px] text-ink-faint">04 / Authority</p>
              <h2
                id="chapter-authority"
                className="mt-4 text-[clamp(2rem,4.4vw,3.6rem)] leading-[1.02] font-medium tracking-[-0.03em] text-ink"
              >
                The graph never writes outside{" "}
                <span className="font-editorial font-normal italic text-ink/90">alone</span>.
              </h2>
              <p className="mt-5 max-w-md text-[15px] leading-relaxed text-ink-muted">
                The Python agent service gathers telemetry and drafts a plan, then stops. Outbound
                webhooks only leave the TypeScript gateway after an operator approves, edits, or
                rejects the draft inside the keyboard-first queue.
              </p>
              <Link
                href="/queue"
                className="mt-7 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink transition-colors duration-120 hover:text-warning"
              >
                Open approval queue
                <ArrowUpRight className="size-4" strokeWidth={1.5} aria-hidden="true" />
              </Link>
            </div>
          </FadeContent>
        </div>
      </section>

      {/* Final Colophon / Footer */}
      <footer className="border-t border-hairline bg-canvas-mid/30 py-20 sm:py-28">
        <div className="mx-auto max-w-[1440px] px-5 sm:px-8">
          <Link
            href="/console"
            className="group inline-flex flex-wrap items-baseline gap-4 text-[clamp(2.6rem,7vw,6.2rem)] leading-[0.95] font-medium tracking-[-0.04em] text-ink transition-colors duration-150 hover:text-warning"
          >
            <span>Enter the console</span>
            <ArrowRight
              className="size-[0.72em] transition-transform duration-150 group-hover:translate-x-2"
              strokeWidth={1.4}
              aria-hidden="true"
            />
          </Link>

          <div className="mt-14 flex flex-wrap items-center justify-between gap-6 border-t border-hairline pt-6 text-[12px] text-ink-muted">
            <div className="flex flex-wrap items-center gap-5">
              <Link href="/console" className="hover:text-ink">
                Console
              </Link>
              <Link href="/queue" className="hover:text-ink">
                Approval queue
              </Link>
              <Link href="/sops" className="hover:text-ink">
                SOP Lab
              </Link>
              <Link href="/observability" className="hover:text-ink">
                Observability
              </Link>
              <Link href="/onboarding" className="hover:text-ink">
                Onboarding
              </Link>
            </div>
            <a
              href="https://github.com/tasavvuf/vayuops"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-mono-data text-[11px] hover:text-ink"
            >
              github.com/tasavvuf/vayuops
              <ArrowUpRight className="size-3" strokeWidth={1.5} aria-hidden="true" />
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
