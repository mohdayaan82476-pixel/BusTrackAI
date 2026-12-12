"use client";

import React, { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Bell,
  ChevronRight,
  Clock,
  Heart,
  MapPin,
  Moon,
  Radio,
  Route,
  Search,
  Sun,
  Volume2,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import {
  formatRouteTitle,
  formatStopName,
} from "@/lib/formatTransit";
import { BusCard } from "@/components/home/BusCard";
import { TripPlannerPanel } from "@/components/planner/TripPlannerPanel";
import { BusTelemetry, VoiceLanguage } from "@/types/transit";

function getSeverityBadge(bus: BusTelemetry) {
  const delay = Math.max(0, Math.round(bus.delayMinutes || 0));
  if (delay >= 6) {
    return {
      text: "text-heavy",
      bg: "bg-subtle border-line",
      label: `Delayed ${delay} min`,
    };
  }
  if (delay >= 1) {
    return {
      text: "text-delay",
      bg: "bg-subtle border-line",
      label: `${delay} min late`,
    };
  }
  return {
    text: "text-live",
    bg: "bg-subtle border-line",
    label: "On time",
  };
}

export function RoutesTabView() {
  const router = useRouter();
  const { buses, setSelectedBusId, pinBus } = useTransit();
  const [filterQuery, setFilterQuery] = useState("");
  const [routesMode, setRoutesMode] = useState<"planner" | "corridors">(
    "planner"
  );

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return buses;
    return buses.filter(
      (bus) =>
        bus.routeNumber.toLowerCase().includes(q) ||
        bus.corridor.toLowerCase().includes(q) ||
        bus.routeName.toLowerCase().includes(q) ||
        bus.origin.toLowerCase().includes(q) ||
        bus.destination.toLowerCase().includes(q)
    );
  }, [buses, filterQuery]);

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-4 flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-bold text-ink">
            Routes &amp; Planner
          </h2>
          <p className="text-[12px] text-muted">
            Plan A → B journeys or browse active routes
          </p>
        </div>
        <div className="inline-flex rounded-card border border-line bg-subtle p-1">
          <button
            type="button"
            onClick={() => setRoutesMode("planner")}
            className={`min-h-[36px] rounded-lg px-2.5 text-[12px] font-semibold transition-colors ${
              routesMode === "planner"
                ? "bg-brand text-white shadow-card"
                : "text-muted hover:text-ink"
            }`}
          >
            A → B Plan
          </button>
          <button
            type="button"
            onClick={() => setRoutesMode("corridors")}
            className={`min-h-[36px] rounded-lg px-2.5 text-[12px] font-semibold transition-colors ${
              routesMode === "corridors"
                ? "bg-brand text-white shadow-card"
                : "text-muted hover:text-ink"
            }`}
          >
            Live ({buses.length})
          </button>
        </div>
      </div>

      {routesMode === "planner" ? (
        <TripPlannerPanel />
      ) : (
        <>
          <div className="relative mb-4 flex min-h-[48px] items-center rounded-card border border-line bg-surface px-3 shadow-card">
            <Search className="mr-2.5 h-4 w-4 text-muted" />
            <input
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter route number or corridor (e.g. 218, LB Nagar)"
              className="w-full bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
            />
          </div>

          {filtered.length === 0 ? (
            <div className="rounded-card border border-line bg-surface p-5 text-center">
              <Route className="mx-auto mb-2 h-5 w-5 text-muted" />
              <p className="text-[14px] font-semibold text-ink">
                No matching active routes
              </p>
              <p className="mt-1 text-[12px] text-muted">
                Try another route number or switch to A → B Plan.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {filtered.map((bus) => {
                const routeLabel =
                  (bus.routeNumber || bus.routeName || bus.id || "BUS").trim() ||
                  "BUS";
                const { title } = formatRouteTitle(
                  bus.routeName,
                  bus.origin,
                  bus.destination
                );
                const badge = getSeverityBadge(bus);

                return (
                  <button
                    key={bus.id}
                    type="button"
                    onClick={() => {
                      pinBus(bus);
                      setSelectedBusId(bus.id);
                      router.push(`/bus/${encodeURIComponent(bus.id)}`);
                    }}
                    className="flex min-h-[80px] w-full flex-col gap-2 rounded-card border border-line bg-surface p-3 text-left shadow-card transition-colors hover:bg-subtle/60"
                  >
                    <div className="flex w-full items-start justify-between gap-2.5">
                      <div className="flex min-w-0 items-start gap-2.5">
                        <span className="flex h-8 w-[56px] shrink-0 items-center justify-center rounded-chip bg-brand px-1.5 text-[14px] font-bold text-white tabular-nums">
                          <span className="truncate">{routeLabel}</span>
                        </span>
                        <div className="min-w-0">
                          <div className="max-h-[38px] overflow-hidden break-words text-[14px] font-semibold leading-[19px] text-ink">
                            {title}
                          </div>
                          <div className="truncate text-[12px] text-muted">
                            {formatStopName(bus.corridor)}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-pill border px-2 py-0.5 text-[11px] font-semibold ${badge.bg} ${badge.text}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    <div className="flex w-full items-center justify-between text-[12px] text-muted tabular-nums">
                      <span className="inline-flex items-center gap-1 truncate">
                        <MapPin className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          Next: {formatStopName(bus.nextStop)}
                        </span>
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-ink">
                        <Clock className="h-3.5 w-3.5 text-muted" />
                        <span>
                          {bus.etaMinutes === null
                            ? "—"
                            : bus.etaMinutes <= 0
                              ? "Arriving"
                              : `${Math.round(bus.etaMinutes)} min`}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-muted" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function FavoritesTabView() {
  const router = useRouter();
  const { buses, favorites, toggleFavorite, setSelectedBusId, pinBus } =
    useTransit();

  const favoriteBuses = useMemo(
    () => buses.filter((b) => favorites.includes(b.id)),
    [buses, favorites]
  );

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-3">
        <h2 className="text-[16px] font-bold text-ink">Saved Routes</h2>
        <p className="text-[12px] text-muted">
          Quick access to your daily TGSRTC buses
        </p>
      </div>

      {favoriteBuses.length === 0 ? (
        <div className="rounded-card border border-line bg-surface p-6 text-center shadow-card">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-subtle text-muted">
            <Heart className="h-5 w-5" />
          </div>
          <p className="text-[14px] font-semibold text-ink">
            No saved buses right now
          </p>
          <p className="mt-1 text-[12px] text-muted">
            Open any live bus and tap the heart icon to save it here for
            one-tap tracking.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {favoriteBuses.map((bus) => (
            <div key={bus.id} className="relative">
              <BusCard
                bus={bus}
                onClick={() => {
                  pinBus(bus);
                  setSelectedBusId(bus.id);
                  router.push(`/bus/${encodeURIComponent(bus.id)}`);
                }}
              />
              <button
                type="button"
                onClick={() => toggleFavorite(bus.id)}
                title="Remove from saved"
                aria-label={`Remove route ${bus.routeNumber} from saved`}
                className="absolute right-3 top-2.5 flex h-9 w-9 items-center justify-center rounded-full bg-subtle text-brand transition-colors hover:bg-brand-tint"
              >
                <Heart className="h-4 w-4 fill-current" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface SettingsTabViewProps {
  onOpenNotifications?: () => void;
  onOpenReport?: () => void;
}

export function SettingsTabView({
  onOpenNotifications,
  onOpenReport,
}: SettingsTabViewProps = {}) {
  const {
    settings,
    updateSettings,
    theme,
    setTheme,
    reports,
    notifiedBusIds,
  } = useTransit();

  const alertCount = reports.length + notifiedBusIds.length;

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-4">
        <h2 className="text-[16px] font-bold text-ink">
          Profile &amp; Settings
        </h2>
        <p className="text-[12px] text-muted">
          Theme, alerts, voice language, and live telemetry
        </p>
      </div>

      <div className="space-y-2.5">
        {/* Notifications & Alerts (moved out of top header) */}
        {onOpenNotifications && (
          <button
            type="button"
            onClick={onOpenNotifications}
            className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:bg-subtle/60"
          >
            <div className="flex items-center gap-3">
              <Bell className="h-5 w-5 text-brand" />
              <div>
                <div className="text-[14px] font-semibold text-ink">
                  Notifications &amp; Bus Alerts
                </div>
                <div className="text-[12px] text-muted">
                  5-min arrival alerts and crowd reports
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {alertCount > 0 && (
                <span className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-pill bg-brand px-2 text-[11px] font-bold text-white tabular-nums">
                  {alertCount}
                </span>
              )}
              <ChevronRight className="h-4 w-4 text-muted" />
            </div>
          </button>
        )}

        {/* Report Issue (moved out of crowded map overlay) */}
        {onOpenReport && (
          <button
            type="button"
            onClick={onOpenReport}
            className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:bg-subtle/60"
          >
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-5 w-5 text-delay" />
              <div>
                <div className="text-[14px] font-semibold text-ink">
                  Report Bus Issue
                </div>
                <div className="text-[12px] text-muted">
                  Share crowding, delay, or breakdown updates
                </div>
              </div>
            </div>
            <ChevronRight className="h-4 w-4 text-muted" />
          </button>
        )}

        {/* Appearance / Theme */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            {theme === "dark" ? (
              <Moon className="h-5 w-5 text-brand" />
            ) : (
              <Sun className="h-5 w-5 text-brand" />
            )}
            <div>
              <div className="text-[14px] font-semibold text-ink">Appearance</div>
              <div className="text-[12px] text-muted">
                Light and Dark map theme
              </div>
            </div>
          </div>
          <div className="inline-flex rounded-card border border-line bg-subtle p-1">
            <button
              type="button"
              onClick={() => setTheme("light")}
              className={`min-h-[36px] rounded-lg px-3 text-[12px] font-semibold transition-colors ${
                theme === "light"
                  ? "bg-surface text-ink shadow-card"
                  : "text-muted hover:text-ink"
              }`}
            >
              Light
            </button>
            <button
              type="button"
              onClick={() => setTheme("dark")}
              className={`min-h-[36px] rounded-lg px-3 text-[12px] font-semibold transition-colors ${
                theme === "dark"
                  ? "bg-surface text-ink shadow-card"
                  : "text-muted hover:text-ink"
              }`}
            >
              Dark
            </button>
          </div>
        </div>

        {/* Live Telemetry */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            <Radio className="h-5 w-5 text-live" />
            <div>
              <div className="text-[14px] font-semibold text-ink">
                Live GPS Updates
              </div>
              <div className="text-[12px] text-muted">
                Stream real-time TGSRTC positions every 3 seconds
              </div>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.liveUpdatesEnabled}
            aria-label="Toggle live GPS updates"
            onClick={() =>
              updateSettings({
                liveUpdatesEnabled: !settings.liveUpdatesEnabled,
              })
            }
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
              settings.liveUpdatesEnabled
                ? "bg-brand"
                : "border border-line bg-subtle"
            }`}
          >
            <span
              className={`block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                settings.liveUpdatesEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Spoken Voice Reply */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            <Volume2 className="h-5 w-5 text-brand" />
            <div>
              <div className="text-[14px] font-semibold text-ink">
                Spoken Voice Replies
              </div>
              <div className="text-[12px] text-muted">
                Read ETA answers aloud during voice search
              </div>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.voiceAudioReply}
            aria-label="Toggle spoken voice replies"
            onClick={() =>
              updateSettings({ voiceAudioReply: !settings.voiceAudioReply })
            }
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
              settings.voiceAudioReply
                ? "bg-brand"
                : "border border-line bg-subtle"
            }`}
          >
            <span
              className={`block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                settings.voiceAudioReply ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Default Voice Language */}
        <div className="rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="mb-2.5 text-[14px] font-semibold text-ink">
            Voice Language
          </div>
          <div className="grid grid-cols-3 gap-2">
            {(["EN", "TE", "HI"] as VoiceLanguage[]).map((lang) => (
              <button
                key={lang}
                type="button"
                onClick={() => updateSettings({ defaultLanguage: lang })}
                className={`min-h-[44px] rounded-card border px-2 text-[13px] font-semibold transition-colors ${
                  settings.defaultLanguage === lang
                    ? "border-brand bg-brand-tint text-brand"
                    : "border-line bg-subtle text-muted hover:text-ink"
                }`}
              >
                {lang === "EN"
                  ? "English"
                  : lang === "TE"
                  ? "తెలుగు"
                  : "हिन्दी"}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
