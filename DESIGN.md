# VayuOps design constitution

VayuOps is a dispatch instrument, not a landing page. Operators open it during a cyclone watch, a port closure, or a heat spike and need to read site status, weather pressure, hazard distance, and a proposed action in seconds. Every screen is judged by how fast it helps someone make a safe decision and how clearly it shows what the system knows versus what it is guessing.

This file is the source of truth for `apps/web`. Before writing frontend code, check this file and the UI skills available in the environment. If a library default conflicts with this document, this document wins.

## Direction

- Matte charcoal weather and maritime dispatch console. Flat, dense, quiet, legible.
- Desktop-first operations layout with real responsive fallbacks down to 375px. No screen should require horizontal scrolling on a phone.
- Map, timeline, and run detail are the three core surfaces. They stay in view together on desktop.
- The UI shows operational state (nominal, watch, severe) and machine state (loading, live, stale, failed) with plain labels and tokens, never with decorative effects.
- Product name in the interface: VayuOps. Wordmark is text, not a mascot.

## Palette

Use CSS custom properties in `globals.css`; no raw hex values in components. MapLibre paint specs are the one exception because MapLibre expressions cannot read CSS variables; `dispatch-map.tsx` keeps hex values there that match these tokens.

The palette started from a matte charcoal constitution (`#1c1c1c` canvas, `#232323` surface, `#2c2c2c` hairlines, `#ededed` ink, `#8c8c8c` muted). The Oceanic Barometer revision keeps those roles and values close: `#1c1c1c` remains `--canvas-mid`, surfaces moved from `#232323` to `#222526`, hairlines became 8% white, and text moved to bone `#f2f1ed`. The current implementation tokens are:

| Token | Value | Use |
| --- | --- | --- |
| `--canvas` | `#121516` | App background, map surround, Act I abyssal canvas |
| `--canvas-mid` | `#1c1c1c` | Mid-depth canvas bands and map panes |
| `--surface` | `#222526` | Panels, cards, table rows, popovers |
| `--surface-raised` | `#292d2e` | Hover rows, selected rows, inputs |
| `--surface-sunken` | `#0e1112` | Wells, code blocks, timeline gutters |
| `--hairline` | `rgba(255, 255, 255, 0.08)` | 1px borders, dividers, table rules |
| `--hairline-strong` | `rgba(255, 255, 255, 0.14)` | Input borders on hover, focused panels |
| `--ink` | `#f2f1ed` | Primary text, primary numbers (bone ink) |
| `--ink-muted` | `#8f9293` | Labels, metadata, secondary text |
| `--ink-faint` | `#5a5e5f` | Disabled text, axis ticks (non-essential only) |
| `--nominal` | `#4ea8a0` | Oxidized teal: nominal class, delivered, healthy |
| `--warning` | `#e59a3c` | Amber: watch class, awaiting approval, stale, single accent |
| `--critical` | `#d15959` | Muted crimson: severe class fills, strokes, icons, large text |
| `--critical-ink` | `#e07a7a` | Crimson text at 11px to 13px so contrast clears 4.5:1 on every surface |
| `--focus` | `#e59a3c` | 2px focus ring with 2px offset |

Rules:

- Amber `#e59a3c` is the only accent color in a default viewport. Use it for the primary action, the watch state, and active selection. Do not flood buttons, charts, and borders with it at the same time.
- Teal and crimson are state colors, not decoration. A nominal site is teal; a watch site is amber; a severe site is crimson.
- Status never relies on color alone. Pair every color with a text label, icon, or pattern (for example `SEVERE`, `WATCH`, `NOMINAL` in mono uppercase, or a filled versus hollow map marker).
- Tinted backgrounds are allowed only as very low-alpha washes (6 to 10 percent) of the state color. No saturated cards, no gradient washes.
- Contrast, measured with the WCAG relative-luminance formula on the Oceanic Barometer tokens: primary ink on canvas is 16.23:1, muted ink on surface is 4.92:1, muted ink on canvas is 5.85:1, amber on canvas is 7.88:1, teal on canvas is 6.49:1. The crimson fill `#d15959` is 4.62:1 on canvas and 3.88:1 on surface, so small crimson text uses `--critical-ink` (`#e07a7a`, 5.32:1 on surface, 6.32:1 on canvas). Do not use `--ink-faint` for essential text; it is 2.35:1 on surface and only for disabled or decorative marks. Do not place muted ink on sunken surface below 14px. State labels on tinted washes use the state text color at full opacity.

## Typography

- UI: **Geist** (fallback `Inter`, then system sans). Loaded through `next/font` so there is no layout shift.
- Display accent (Act I `/` only): **Instrument Serif** italic for editorial chapter lines. Never used for controls, tables, or operational data.
- Data: **IBM Plex Mono** (fallback `JetBrains Mono`, then ui-monospace), the `--font-ibm-plex-mono` variable. Every number that an operator compares across rows or time uses `font-mono-data` with `tabular-nums`: coordinates, wind speed and gust, pressure, precipitation, visibility, temperature, latency, token counts, cost, distance, timestamps.
- Base body 14px with 1.45 line-height in the app shell; 16px/1.55 for long-form text such as SOP previews.
- Labels: 11px uppercase, letter-spacing `0.08em`, weight 500, muted ink.
- Panel titles: 13px weight 600, sentence case. Page titles: 20px weight 600. No oversized marketing hero headlines on operations screens; Act I uses its display type deliberately on `/` only.
- Data values: 13px to 15px mono. A KPI is a label plus a value plus a unit; never a giant gradient number.
- Negative letter-spacing only on page titles above 20px. Do not use italic for emphasis on operations screens.

## Space, shape, and depth

- 4px base grid. Spacing scale: 4, 8, 12, 16, 20, 24, 32, 40, 48.
- Radius: 2px for inputs, badges, and buttons; 4px for panels and popovers. Nothing pill-shaped except an optional status dot.
- Hairlines are 1px `--hairline`. Panels are separated by borders and spacing, not drop shadows.
- No glassmorphism, no blur backdrops, no glow, no inner neon, no floating 3D cards. A single subtle `0 8px 24px rgba(0,0,0,0.32)` shadow is allowed for modals and dropdowns only.
- Map style: muted dark basemap desaturated toward charcoal with teal water. Site markers are crisp dots or diamonds with a 1px hairline ring; the selected marker gets an amber ring. Hazard polygons use a 1px state-colored stroke with a 10 percent fill. No animated radar glow.

## Layout

- App shell: compact 48px top bar (product mark, live clock in UTC mono, command palette, connection state) and a fixed 56px icon navigation rail with tooltips and a badge for awaiting approvals from 768px up; content area, with resizable side panels on `/console` and `/queue` for the selected site or run. Navigation collapses into a sheet below 768px.
- Act I landing (`/`): the Oceanic Barometer editorial showcase. It reads from `RISK_EVAL_REPORT` and the gateway health endpoints, links into `/console`, and forwards old `/?site=<id>` deep links to `/console?site=<id>`.
- Dispatch console (`/console`): MapLibre map (bundled Natural Earth 110m vector atlas by default, optional OpenFreeMap dark tiles with fallback) plus a resizable site strip, 24h weather strip, PyTorch vs rule baseline bars, and SSE triage trace. Selection docks without hiding the selected marker.
- Run detail lives in the approval queue (`/queue?run=<id>`): trace timeline, drafted plan and edit diff, evidence citations, and delivery receipts. On narrow screens they stack in that order.
- Approvals (`/queue`): queue on the left, review pane on the right. The approve dialog uses a deliberate "slide to arm" control (range input) with a keyboard fallback (`End` key) before the approve button enables. Rejection requires a reason tag.
- SOP library (`/sops`): upload dropzone, indexed documents table, and dense vs lexical vs hybrid comparison with local RRF `k`/weight preview sliders.
- Observability (`/observability`): latency percentiles, token spend, model usage, feedback tags, risk distribution, eval report.
- Onboarding (`/onboarding`): two-step site and webhook setup with a coordinate pad and signed test ping.
- Login (`/login`): split sign-in beside a single `Radar` canvas; default target after login is `/console`.
- Typography and density favor scanning: 36px to 40px table rows, sticky table headers, monospaced numeric columns, right-aligned numbers.
- Loading uses skeletons that match final geometry and height. Empty states state what is missing and the one action that fixes it. Error states show what failed, the last known value, and a retry control.

## Interaction and motion

- Motion is functional and short: 120ms for hover and press, 180ms for drawers and popovers, 240ms for map fly-to. Easing `cubic-bezier(0.2, 0, 0, 1)`. Exit is faster than enter.
- Respect `prefers-reduced-motion: reduce`: remove fly-to animation, card staggers, and drag springs; state changes still happen immediately.
- Drag interactions are first-class where they remove friction, and each one has a click or keyboard equivalent:
  - Drag a site marker on the map to re-pin or inspect nearby hazards; marker release snaps to the site coordinate.
  - Drag the timeline playhead to scrub forecast hours; the risk readout and map layer update as the handle moves.
  - Drag a proposed action card from the review column onto the approval lane to stage it; drag-to-confirm for approve is the deliberate final gesture, not a tiny toggle.
  - Drag table column dividers to resize; double-click resets.
- Every drag surface exposes pointer, touch, and keyboard controls (arrow keys move by one step, Home/End jump to the boundary). Use pointer capture and never rely on hover alone.
- Interactive hit targets are at least 44px on touch and at least 32px with 8px spacing on desktop. Visible `:focus-visible` ring on every control. `cursor: grab` / `grabbing` on draggable handles.
- Optimistic updates only for reversible UI state. Approvals, rejections, and webhook sends wait for server confirmation and show pending state in place.
- Keyboard shortcuts: `/` opens the command palette, `?` opens the shortcut list, `g h` `/`, `g d` `/console`, `g a` `/queue`, `g s` `/sops`, `g o` `/observability`, `g n` `/onboarding`, `j`/`k` move through sites on `/console` and through runs on `/queue`, `A`/`E`/`R` focus approve, edit JSON, and reject on the open run, `Escape` closes drawers and dialogs. Shortcuts pause while typing in an input, textarea, or select.
- Toasts sit bottom-left, last 5 seconds, never stack more than three, and never cover the approval control.
- No fake progress bars, no pulsing "AI is thinking" orbs, no typewriter text. Streaming tokens appear as plain text with a thin amber caret; reasoning steps are a timestamped trace list with durations.

## Component rules

- Buttons: three variants. Primary = amber background with near-black text, used once per view. Secondary = surface with hairline border. Ghost = text only for tertiary actions. Destructive = crimson text or border, never a filled crimson primary unless the modal confirms rejection.
- Inputs: sunken surface, 1px hairline, 2px radius, label above the field, hint below, error text in crimson next to the field. No placeholder-only labels.
- Tables: hairline row separators, no zebra stripes, hover raises surface, selected row gets a 2px amber left rule. Numeric columns use mono and `tabular-nums`.
- Badges: square 2px radius, 11px mono uppercase, state tint background at 10 percent alpha, 1px state border at 35 percent alpha, state-colored text (crimson badges use `--critical-ink`). Text is always present; badges never rely on color alone.
- Risk meter: a 3-stop segmented meter (nominal, watch, severe) with a precise numeric score beside it. Never a circular gauge with glow.
- Icons: Lucide SVG icons at 16px, 1.5px stroke, `aria-hidden` when decorative. No emoji anywhere in product UI, docs, commits, or seed copy.
- Charts: thin 1px lines, muted grid, mono axis labels, direct labels over legends where possible, hatched fills for hazard bands, and a table fallback or accessible summary.
- Citations in agent output: inline numbered chips that open a popover with SOP title, heading path, and page number. Never invent a citation style that hides the source.

## Banned

- Purple or cyan neon gradients, gradient text, aurora blobs, glowing borders, glassmorphism, frosted cards.
- `bg-slate-950`, `bg-black`, Tailwind indigo/violet/cyan palettes, or default shadcn dark zinc without the tokens above.
- Emoji KPI grids, emoji icons, emoji status markers, emoji anywhere in the interface.
- Fake pulsing AI orbs, synthetic "thinking" animations, fake live tickers, fake metrics, fake testimonials.
- Generic marketing hero pages with a centered headline, invented claims, or a gradient call-to-action. Act I `/` is a data-backed editorial overview with real repo metrics and a link into `/console`, not a sales page.
- 3D tilt cards, parallax hero sections, confetti, excessive rounded corners, pill forests, neon map tiles.
- Hover-only affordances and drag-only interactions without keyboard equivalents.

## Accessibility baseline

- WCAG 2.2 AA: 4.5:1 text contrast, 3:1 non-text contrast for controls and chart lines, visible focus, logical focus order, and focus trapping in modals and drawers.
- Use real buttons, links, table semantics, and landmarks. Add `aria-live="polite"` for ingestion status and run-state changes; never announce every streaming token.
- Every icon-only button has an accessible name. Every map marker is reachable through the site list with identical actions.
- Respect reduced motion and never disable zoom. Touch targets are at least 44px.
- Test at 375px, 768px, 1024px, and 1440px widths before calling a screen done.

## Copy voice

Short, declarative, operational. Say what happened, where, when, and what the operator can do. Use units and UTC timestamps. Example: `Wind gust 78 km/h at Mundra Port, 14:00 UTC. Forecast exceeds site watch threshold for 6 more hours.` Avoid assistant phrasing, exclamation marks, and anthropomorphic model talk.

## Note on UI skills

The `ui-ux-pro-max` design-system query for this product recommended an app-shell pattern (sidebar, filterable table, detail panel), dense dashboard spacing, SVG icons, visible focus, and reduced motion. Those structural recommendations are adopted above. Its default palette (cyan primary, slate surfaces) is rejected because this constitution fixes the matte charcoal, amber, teal, and crimson tokens.

## Art direction & component ledger (Oceanic Barometer / Storm Atlas)

The interface splits into two deliberate acts:
- **Act I (`/`)**: Full-bleed editorial living showcase built as an oceanic barometer — monumental `Geist` grotesque paired with `Instrument Serif` italic display accents, `IBM Plex Mono` (`tabular-nums`) strictly for numeric instruments, `#121516` → `#1c1c1c` abyssal charcoal canvas, `#222526` matte planes, `rgba(255,255,255,0.08)` single-axis hairlines, `#f2f1ed` bone ink, `#4ea8a0` oxidized ocean teal, `#e59a3c` maritime amber, `#d15959` storm crimson.
- **Act II (`/console`, `/queue`, `/sops`, `/observability`, `/onboarding`, `/login`)**: Calm, fast operational workspace with a bundled Natural Earth 110m local vector atlas (`world-atlas` + `topojson-client`) as the instant zero-CDN default map, optional OpenFreeMap dark tiles toggle with automatic fallback, compact 56px desktop icon rail with avatar popover, sentence-case labels, and a sticky triage footer.

### Free React Bits 2.0 component ledger

Every component below came from the free `@react-bits/{Name}-TS-TW` registry (`https://reactbits.dev/r/registry.json`). Zero Pro items are used.

| Component | Route / Role | Why it earned its place | Source & prop tweaks |
| --- | --- | --- | --- |
| `GradientWaves` | `/` Hero | Atmospheric ocean-swell shader evoking storm pressure | `horizonColor="#121516"`, `waveColor="#1e4d4a"`, `crestColor="#76c5bc"`, `speed={0.18}`, `tilt={56}`, `fogDepth={22}`, `sheen={0.18}`, `grain={0.015}`, `quality="low"`, `dpr={1}`, `intro={false}`, `mouseInteraction={false}`. Unmounts off-screen via `useInViewMount` so only one WebGL context stays alive. |
| `BlurText` | `/` Hero `<h1>` | Crisp editorial soft-focus entrance for *"Read the storm."* | `animateBy="words"`, `direction="bottom"`, `delay={70}`, `stepDuration={0.42}`, `trigger="load"`, `blur={6}`, `distance={18}`. |
| `Magnet` | `/` Hero CTA | Subtle tactile pull toward *"Enter live console"* | `padding={48}`, `magnetStrength={0.28}`, `maxOffset={12}`. |
| `MagnetLines` | `/` Chapter `01 / Signal` | Interactive wind-vector needle array responding to pointer | `rows={9}`, `columns={15}`, `mode="attract"`, `shape="needle"`, `lineColor="rgba(242,241,237,0.24)"`, `accentColor="#4ea8a0"`, `edgeFade={0.45}`, `maxDevicePixelRatio={1.25}`, `intro={false}`. Mounts only when scrolled past hero (`!heroInView && signalInView`). |
| `TrueFocus` | `/` Chapter `03 / Evidence` | Highlights exact SOP threshold tokens (`CRANE-L2 · 55km/h · 6h-drop`) | `focusStyle="brackets"`, `borderColor="#e59a3c"`, `glowColor="transparent"`, `borderWidth={1.5}`, `cornerSize={10}`, `blurAmount={0}` under reduced motion. |
| `FadeContent` | `/` Chapters `01–04` | Quiet scroll-linked section reveals | `effect="fade"`, `duration={0.6}`, `trigger="scroll"`, `once`. |
| `DecryptedText` | `/`, `/console`, `/queue` | One short decode-in stamp per focal telemetry header | Hero coordinate line, `/console` risk verdict, `/queue` run status stamp. `loop={false}`, skipped under `prefers-reduced-motion`. |
| `CountUp` | `/`, `/console`, `/observability` | Mechanical settle for numeric telemetry and report metrics | `duration={0.55–0.6}`, `tabular-nums`, `trigger="view"`. Snaps immediately under `prefers-reduced-motion`. |
| `SpotlightCard` | `/`, `/console`, `/queue`, `/sops` | Barely perceptible brushed-metal edge response on focal cards | `intensity={0.05–0.07}`, `borderGlow={0.12–0.14}`, `flare={false}`, `grain={0}`, matte CSS token overrides (`--surface` / `--hairline`, zero shadow). |
| `AnimatedList` | `/queue` | Keyboard-first pending approval list | `frame={false}`, arrow-key nav enabled, matte row styling. |
| `ElasticSlider` | `/sops` | Tactile RRF `k` and dense/lexical weight sliders | Styled with `--hairline-strong` track and `--warning` active range/thumb; client-side preview only. |
| `Crosshair` | `/onboarding` | Scoped targeting overlay on the equirectangular coordinate pad | `containerRef` inside `isolate overflow-hidden`, `showCoordinates={false}`, `targetEffect="lock"`, `targetSelector="[data-crosshair-target]"`, `color` read from `--warning`. |
| `Radar` | `/login` | Calm oceanic-teal sweep beside the sign-in panel | `dpr={1.5}`, `mouseInteraction={false}`, `grain={0.015}`, `glow={0.3}`, pauses off-screen / tab-hidden / reduced-motion. Never mounted with MapLibre. |
| `Noise` | Global app shell | Faint static matte print texture | `fps={0}`, `opacity={0.025}`, `fixed`, `zIndex={1}` — zero rAF loop. |
| `Topography`, `Counter`, `AnimatedContent` | Installed · unused | Backup free alternatives | Tree-shaken out of production bundles. |

### Performance & canvas guardrails

- Max 1 heavy WebGL canvas alive at any scroll position or route (`/` swaps between `GradientWaves` in the hero and `MagnetLines` in Chapter 01 via `useInViewMount`; `/login` runs `Radar`; `/console` runs MapLibre GL JS with zero overlapping animated canvas).
- `Providers` wraps the entire app in `<MotionConfig reducedMotion="user">`.
- `dispatch-map.tsx` uses hex values inside MapLibre GL style paint specs because MapLibre expressions do not resolve CSS `var(--token)` strings; those colors match the Oceanic Barometer tokens above.
- `apps/web/src/components/ui/switch.tsx` and all form controls keep explicit labels, `aria-live` status updates, and visible `:focus-visible` amber rings.
