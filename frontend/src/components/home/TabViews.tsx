"use client";

import React, { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  BarChart3,
  Bus,
  Clock,
  Search,
  Star,
  Volume2,
  Radio,
  MapPin,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { getRouteSummaries } from "@/lib/mockTransitData";
import { BusStatusSeverity, VoiceLanguage } from "@/types/transit";

const STATUS_BADGE: Record<BusStatusSeverity, string> = {
  on_time: "bg-[#10B981]/15 text-[#10B981]",
  minor_delay: "bg-[#F59E0B]/15 text-[#F59E0B]",
  heavy_delay: "bg-[#EF4444]/15 text-[#EF4444]",
};

export function RoutesTabView() {
  const router = useRouter();
  const { buses, favorites, toggleFavorite } = useTransit();
  const [filter, setFilter] = useState("");

  const summaries = useMemo(() => {
    const all = getRouteSummaries(buses);
    const q = filter.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (r) =>
        r.routeNumber.toLowerCase().includes(q) ||
        r.title.toLowerCase().includes(q) ||
        r.majorStops.some((s) => s.toLowerCase().includes(q))
    );
  }, [buses, filter]);

  return (
    <div className="flex flex-1 flex-col overflow-y-auto bg-[#121212] px-4 pt-16 pb-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-bold text-white">TGSRTC Live Routes</h1>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            Hyderabad corridors with real-time ETA telemetry
          </p>
        </div>
        <button
          type="button"
          onClick={() => router.push("/analytics")}
          className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-[#10B981] hover:bg-emerald-500/20"
        >
          <BarChart3 className="h-3.5 w-3.5" />
          <span>Analytics</span>
        </button>
      </div>

      <div className="mt-4 flex items-center gap-2 rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] px-3 py-2.5">
        <Search className="h-4 w-4 text-[#A1A1AA]" />
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Search route number or stop (e.g. 5A, KPHB)..."
          className="w-full bg-transparent text-sm text-white placeholder:text-[#A1A1AA] focus:outline-none"
        />
      </div>

      <div className="mt-4 space-y-3">
        {summaries.map((route) => {
          const isFav = favorites.includes(route.busId);
          return (
            <div
              key={route.routeNumber}
              className="rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-3.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex items-center gap-1 rounded-lg bg-[#10B981] px-2.5 py-1 text-xs font-bold text-[#09090B]">
                    <Bus className="h-3.5 w-3.5" />
                    {route.routeNumber}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-white">
                      {route.title}
                    </p>
                    <p className="text-[11px] text-[#A1A1AA]">
                      {route.corridor} • Every {route.frequencyMins} mins
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => toggleFavorite(route.busId)}
                  aria-label={`Toggle favorite ${route.routeNumber}`}
                  className="rounded-lg p-1.5 text-[#A1A1AA] hover:bg-[#2C2C2E]"
                >
                  <Star
                    className={`h-4 w-4 ${
                      isFav ? "fill-[#F59E0B] text-[#F59E0B]" : ""
                    }`}
                  />
                </button>
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-[#2C2C2E] pt-2.5">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      STATUS_BADGE[route.severity]
                    }`}
                  >
                    {route.statusLabel}
                  </span>
                  <span className="flex items-center gap-1 text-xs text-[#A1A1AA]">
                    <Clock className="h-3.5 w-3.5" />
                    Next in {route.nextEtaMinutes} min
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    router.push(`/bus/${encodeURIComponent(route.busId)}`)
                  }
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#10B981] hover:underline"
                >
                  <span>Track</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function FavoritesTabView() {
  const router = useRouter();
  const { buses, favorites, toggleFavorite } = useTransit();

  const favBuses = buses.filter((b) => favorites.includes(b.id));

  return (
    <div className="flex flex-1 flex-col overflow-y-auto bg-[#121212] px-4 pt-16 pb-6">
      <h1 className="text-lg font-bold text-white">Favorite Buses</h1>
      <p className="mt-0.5 text-xs text-[#A1A1AA]">
        Quick access to your daily Hyderabad commute routes
      </p>

      {favBuses.length === 0 ? (
        <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-[#2C2C2E] bg-[#1C1C1E] p-8 text-center">
          <Star className="mb-3 h-8 w-8 text-[#A1A1AA]" />
          <p className="text-sm font-semibold text-white">
            No favorites saved yet
          </p>
          <p className="mt-1 text-xs text-[#A1A1AA]">
            Star any route in the Routes tab to pin it here.
          </p>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {favBuses.map((bus) => (
            <div
              key={bus.id}
              onClick={() => router.push(`/bus/${encodeURIComponent(bus.id)}`)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  router.push(`/bus/${encodeURIComponent(bus.id)}`);
                }
              }}
              className="cursor-pointer rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-4 transition-colors hover:border-[#3F3F46]"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="rounded-lg bg-[#10B981] px-2.5 py-1 text-xs font-bold text-[#09090B]">
                    {bus.routeNumber}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-white">
                      {bus.routeName}
                    </p>
                    <p className="text-xs text-[#A1A1AA]">
                      Next stop: {bus.nextStop}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFavorite(bus.id);
                  }}
                  aria-label={`Remove ${bus.routeNumber} from favorites`}
                  className="rounded-lg p-1.5 hover:bg-[#2C2C2E]"
                >
                  <Star className="h-4 w-4 fill-[#F59E0B] text-[#F59E0B]" />
                </button>
              </div>

              <div className="mt-3 flex items-center justify-between text-xs">
                <span className="text-[#10B981] font-semibold">
                  Arriving in {bus.etaMinutes} mins ({bus.distanceKm} km)
                </span>
                <span className="text-[#A1A1AA]">{bus.speedKmh} km/h</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function SettingsTabView() {
  const { settings, updateSettings } = useTransit();

  return (
    <div className="flex flex-1 flex-col overflow-y-auto bg-[#121212] px-4 pt-16 pb-6">
      <h1 className="text-lg font-bold text-white">Transit Preferences</h1>
      <p className="mt-0.5 text-xs text-[#A1A1AA]">
        Customize live telemetry, alerts, and voice assistant
      </p>

      <div className="mt-4 space-y-3">
        {/* Live simulation toggle */}
        <div className="flex items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-4">
          <div className="flex items-center gap-3">
            <Radio className="h-5 w-5 text-[#10B981]" />
            <div>
              <p className="text-sm font-semibold text-white">
                Live GPS Polling (3s)
              </p>
              <p className="text-xs text-[#A1A1AA]">
                Stream real-time Hyderabad bus positions
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() =>
              updateSettings({
                liveUpdatesEnabled: !settings.liveUpdatesEnabled,
              })
            }
            className={`h-6 w-11 rounded-full p-0.5 transition-colors ${
              settings.liveUpdatesEnabled ? "bg-[#10B981]" : "bg-[#2C2C2E]"
            }`}
          >
            <span
              className={`block h-5 w-5 rounded-full bg-white transition-transform ${
                settings.liveUpdatesEnabled ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        {/* Voice audio response */}
        <div className="flex items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-4">
          <div className="flex items-center gap-3">
            <Volume2 className="h-5 w-5 text-[#10B981]" />
            <div>
              <p className="text-sm font-semibold text-white">
                Spoken Voice Replies
              </p>
              <p className="text-xs text-[#A1A1AA]">
                Speak ETA answers aloud via Web Speech
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() =>
              updateSettings({ voiceAudioReply: !settings.voiceAudioReply })
            }
            className={`h-6 w-11 rounded-full p-0.5 transition-colors ${
              settings.voiceAudioReply ? "bg-[#10B981]" : "bg-[#2C2C2E]"
            }`}
          >
            <span
              className={`block h-5 w-5 rounded-full bg-white transition-transform ${
                settings.voiceAudioReply ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        {/* Compact markers */}
        <div className="flex items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-4">
          <div className="flex items-center gap-3">
            <MapPin className="h-5 w-5 text-[#10B981]" />
            <div>
              <p className="text-sm font-semibold text-white">
                Compact Map Pills
              </p>
              <p className="text-xs text-[#A1A1AA]">
                Smaller bus route badges on dense corridors
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() =>
              updateSettings({ compactMarkers: !settings.compactMarkers })
            }
            className={`h-6 w-11 rounded-full p-0.5 transition-colors ${
              settings.compactMarkers ? "bg-[#10B981]" : "bg-[#2C2C2E]"
            }`}
          >
            <span
              className={`block h-5 w-5 rounded-full bg-white transition-transform ${
                settings.compactMarkers ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        {/* Default voice language */}
        <div className="rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-4">
          <p className="text-sm font-semibold text-white">
            Default Voice Language
          </p>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            Used for speech recognition and ETA replies
          </p>
          <div className="mt-3 grid grid-cols-3 gap-2">
            {(["EN", "TE", "HI"] as VoiceLanguage[]).map((lang) => {
              const active = settings.defaultLanguage === lang;
              return (
                <button
                  key={lang}
                  type="button"
                  onClick={() => updateSettings({ defaultLanguage: lang })}
                  className={`rounded-lg border py-2 text-xs font-semibold transition-colors ${
                    active
                      ? "border-[#10B981] bg-[#10B981] text-[#09090B]"
                      : "border-[#2C2C2E] bg-[#121212] text-[#A1A1AA] hover:text-white"
                  }`}
                >
                  {lang === "EN"
                    ? "English"
                    : lang === "TE"
                      ? "తెలుగు (TE)"
                      : "हिन्दी (HI)"}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
