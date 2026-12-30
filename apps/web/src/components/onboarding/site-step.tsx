"use client";

import { useId, useState, type FormEvent } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Loader2, MapPin, Plus } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errorMessage } from "@/lib/api";
import { formatCoordPair } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { SITE_TYPE_OPTIONS, THRESHOLD_FIELDS, THRESHOLD_PRESETS } from "@/lib/risk";
import { createSiteSchema, fieldErrors } from "@/lib/schemas";
import type { Site } from "@/lib/types";
import { cn } from "@/lib/utils";
import { CoordinatePad } from "./coordinate-pad";

export interface SiteStepProps {
  canCreate: boolean;
  createdSite: Site | null;
  onSiteCreated: (site: Site) => void;
  onResetSite: () => void;
  onContinue: () => void;
}

const DEFAULT_LAT = 22.84;
const DEFAULT_LON = 69.7;

/** Step 1 of /onboarding: place a monitored site and pick its threshold rubric. */
export function SiteStep({
  canCreate,
  createdSite,
  onSiteCreated,
  onResetSite,
  onContinue,
}: SiteStepProps) {
  const nameId = useId();
  const typeId = useId();
  const latId = useId();
  const lonId = useId();

  const [name, setName] = useState("");
  const [siteType, setSiteType] = useState<string>("port");
  const [latText, setLatText] = useState(String(DEFAULT_LAT));
  const [lonText, setLonText] = useState(String(DEFAULT_LON));
  const [presetId, setPresetId] = useState<string>(THRESHOLD_PRESETS[0].id);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const latNum = latText.trim() === "" ? Number.NaN : Number(latText);
  const lonNum = lonText.trim() === "" ? Number.NaN : Number(lonText);
  const preset =
    THRESHOLD_PRESETS.find((item) => item.id === presetId) ?? THRESHOLD_PRESETS[0];

  const handlePadChange = (next: { lat: number; lon: number }) => {
    setLatText(String(next.lat));
    setLonText(String(next.lon));
    setErrors((current) => {
      if (!current.lat && !current.lon) return current;
      const copy = { ...current };
      delete copy.lat;
      delete copy.lon;
      return copy;
    });
  };

  const resetForAnother = () => {
    setName("");
    setSiteType("port");
    setLatText(String(DEFAULT_LAT));
    setLonText(String(DEFAULT_LON));
    setPresetId(THRESHOLD_PRESETS[0].id);
    setErrors({});
    setFormError(null);
    onResetSite();
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreate || submitting || createdSite) return;

    const parsed = createSiteSchema.safeParse({
      name,
      site_type: siteType,
      lat: latNum,
      lon: lonNum,
      risk_thresholds: { ...preset.thresholds },
    });

    if (!parsed.success) {
      const nextErrors = fieldErrors(parsed.error);
      if (!Number.isFinite(latNum)) nextErrors.lat = "enter a number between -90 and 90";
      if (!Number.isFinite(lonNum)) nextErrors.lon = "enter a number between -180 and 180";
      setErrors(nextErrors);
      setFormError(null);
      return;
    }

    setErrors({});
    setFormError(null);
    setSubmitting(true);
    try {
      const site = await gateway.createSite({
        name: parsed.data.name,
        site_type: parsed.data.site_type,
        lat: parsed.data.lat,
        lon: parsed.data.lon,
        risk_thresholds: parsed.data.risk_thresholds,
      });
      toast.success(`Created "${site.name}"`, {
        description: `${formatCoordPair(site.lat, site.lon, 3)} · ${preset.label}`,
      });
      onSiteCreated(site);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  const disabled = !canCreate || submitting || Boolean(createdSite);

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      {!canCreate ? (
        <p className="rounded-[2px] border border-hairline bg-surface-sunken px-3 py-2 text-[12px] leading-relaxed text-ink-muted">
          Operator or admin role is required to create monitored sites. You can still inspect the
          coordinate pad and threshold presets below.
        </p>
      ) : null}

      {createdSite ? (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-start gap-3 rounded-[4px] border border-nominal/35 bg-nominal/[0.06] px-3.5 py-3"
        >
          <CheckCircle2
            className="mt-0.5 size-4 shrink-0 text-nominal"
            strokeWidth={1.5}
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-ink">
              Site created: {createdSite.name}
            </p>
            <p className="mt-0.5 font-mono-data text-[11px] text-ink-muted tabular-nums">
              {createdSite.site_type} · {formatCoordPair(createdSite.lat, createdSite.lon, 3)} · id{" "}
              {createdSite.id}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={resetForAnother}>
              <Plus className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              Add another
            </Button>
            <Button type="button" size="sm" onClick={onContinue}>
              Continue to SOPs and webhook
              <ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <section
          aria-label="Site details"
          className="rounded-[4px] border border-hairline bg-surface"
        >
          <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
            <MapPin className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
            <h2 className="text-[13px] font-semibold text-ink">Site details</h2>
          </header>

          <div className="space-y-4 px-3.5 py-3.5">
            <div className="space-y-1.5">
              <Label htmlFor={nameId} className="text-[12px] text-ink-muted">
                Site name
              </Label>
              <Input
                id={nameId}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (errors.name) {
                    setErrors((current) => {
                      const copy = { ...current };
                      delete copy.name;
                      return copy;
                    });
                  }
                }}
                disabled={disabled}
                maxLength={120}
                placeholder="e.g. Pipavav Berth 4"
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? `${nameId}-error` : undefined}
                className={cn(errors.name && "border-critical/60")}
              />
              {errors.name ? (
                <p id={`${nameId}-error`} className="text-[11px] text-critical-ink">
                  {errors.name}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={typeId} className="text-[12px] text-ink-muted">
                Site type
              </Label>
              <Select value={siteType} onValueChange={setSiteType} disabled={disabled}>
                <SelectTrigger id={typeId} className="w-full">
                  <SelectValue placeholder="Choose a site type" />
                </SelectTrigger>
                <SelectContent position="popper">
                  {SITE_TYPE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errors.site_type ? (
                <p className="text-[11px] text-critical-ink">{errors.site_type}</p>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={latId} className="text-[12px] text-ink-muted">
                  Latitude
                </Label>
                <Input
                  id={latId}
                  type="number"
                  step="0.001"
                  min={-90}
                  max={90}
                  value={latText}
                  onChange={(event) => {
                    setLatText(event.target.value);
                    if (errors.lat) {
                      setErrors((current) => {
                        const copy = { ...current };
                        delete copy.lat;
                        return copy;
                      });
                    }
                  }}
                  disabled={disabled}
                  aria-invalid={Boolean(errors.lat)}
                  aria-describedby={errors.lat ? `${latId}-error` : undefined}
                  className={cn("font-mono-data tabular-nums", errors.lat && "border-critical/60")}
                />
                {errors.lat ? (
                  <p id={`${latId}-error`} className="text-[11px] text-critical-ink">
                    {errors.lat}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={lonId} className="text-[12px] text-ink-muted">
                  Longitude
                </Label>
                <Input
                  id={lonId}
                  type="number"
                  step="0.001"
                  min={-180}
                  max={180}
                  value={lonText}
                  onChange={(event) => {
                    setLonText(event.target.value);
                    if (errors.lon) {
                      setErrors((current) => {
                        const copy = { ...current };
                        delete copy.lon;
                        return copy;
                      });
                    }
                  }}
                  disabled={disabled}
                  aria-invalid={Boolean(errors.lon)}
                  aria-describedby={errors.lon ? `${lonId}-error` : undefined}
                  className={cn("font-mono-data tabular-nums", errors.lon && "border-critical/60")}
                />
                {errors.lon ? (
                  <p id={`${lonId}-error`} className="text-[11px] text-critical-ink">
                    {errors.lon}
                  </p>
                ) : null}
              </div>
            </div>

            <CoordinatePad
              lat={latNum}
              lon={lonNum}
              disabled={disabled}
              onChange={handlePadChange}
            />
          </div>
        </section>

        <section
          aria-label="Risk threshold preset"
          className="rounded-[4px] border border-hairline bg-surface"
        >
          <header className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
            <h2 className="text-[13px] font-semibold text-ink">Risk thresholds</h2>
            <Badge variant="secondary">{preset.id.replace(/_/g, " ")}</Badge>
          </header>

          <div className="space-y-4 px-3.5 py-3.5">
            <fieldset disabled={disabled} className="space-y-2">
              <legend className="label-caps mb-1.5">Preset rubric</legend>
              {THRESHOLD_PRESETS.map((item) => {
                const selected = item.id === preset.id;
                return (
                  <label
                    key={item.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-[4px] border px-3 py-2.5 transition-colors duration-120",
                      selected
                        ? "border-warning/60 bg-warning/[0.06]"
                        : "border-hairline bg-surface-sunken hover:border-hairline-strong",
                      disabled && "cursor-not-allowed opacity-70",
                    )}
                  >
                    <input
                      type="radio"
                      name="threshold-preset"
                      value={item.id}
                      checked={selected}
                      onChange={() => setPresetId(item.id)}
                      className="mt-1 accent-[var(--warning)]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-medium text-ink">{item.label}</span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-muted">
                        {item.description}
                      </span>
                      <span className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono-data text-[10px] text-ink-muted tabular-nums">
                        <span>
                          gust {item.thresholds.wind_gust_watch_kmh}/
                          {item.thresholds.wind_gust_severe_kmh} km/h
                        </span>
                        <span>
                          wind {item.thresholds.wind_watch_kmh}/{item.thresholds.wind_severe_kmh} km/h
                        </span>
                        <span>
                          heat {item.thresholds.heat_watch_c}/{item.thresholds.heat_severe_c} °C
                        </span>
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>

            <div className="border-t border-hairline pt-3">
              <p className="label-caps mb-2">Selected rubric values</p>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
                {THRESHOLD_FIELDS.map((field) => (
                  <div key={field.key} className="border-b border-hairline pb-1">
                    <dt className="text-[10px] text-ink-muted">{field.label}</dt>
                    <dd className="font-mono-data text-[12px] text-ink tabular-nums">
                      {preset.thresholds[field.key]}{" "}
                      <span className="text-[10px] text-ink-faint">{field.unit}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </section>
      </div>

      {formError ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-[2px] border border-critical/40 bg-critical/10 px-3 py-2 text-[12px] leading-relaxed text-critical-ink"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>{formError}</span>
        </p>
      ) : null}

      {!createdSite ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-3">
          <p className="text-[12px] text-ink-muted">
            Sites are scored immediately against the Open-Meteo hourly forecast on the dispatch map.
          </p>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onContinue}>
              Skip to step 2
            </Button>
            <Button type="submit" size="sm" disabled={disabled}>
              {submitting ? (
                <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <MapPin className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              )}
              {submitting ? "Creating site…" : "Create site"}
            </Button>
          </div>
        </div>
      ) : null}
    </form>
  );
}
