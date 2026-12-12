"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Database,
  Gauge,
  Moon,
  RefreshCw,
  Sun,
  Zap,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { fetchAnalyticsOverview, retrainDelayModel } from "@/lib/api";
import { formatRouteTitle } from "@/lib/formatTransit";
import { AnalyticsOverview, RetrainResult } from "@/types/transit";
import {
  CongestedRoutesBarChart,
  CorridorSpeedDelayChart,
} from "@/components/analytics/AnalyticsCharts";

export default function AnalyticsPage() {
  const router = useRouter();
  const { buses, dataSource, theme, toggleTheme } = useTransit();
  const busesRef = useRef(buses);
  busesRef.current = buses;

  const [overview, setOverview] = useState<AnalyticsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [retraining, setRetraining] = useState(false);
  const [retrainFeedback, setRetrainFeedback] = useState<RetrainResult | null>(
    null
  );

  const loadOverview = useCallback(async () => {
    const data = await fetchAnalyticsOverview(busesRef.current);
    setOverview(data);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadOverview();
    const timer = setInterval(() => {
      void loadOverview();
    }, 15000);
    return () => clearInterval(timer);
  }, [loadOverview]);

  const handleRetrain = async () => {
    setRetraining(true);
    const res = await retrainDelayModel();
    setRetraining(false);
    if (res) {
      setRetrainFeedback(res);
      await loadOverview();
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas">
      {/* Header */}
      <header className="flex shrink-0 items-center justify-between border-b border-line bg-surface px-4 py-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/")}
            aria-label="Back to Home Map"
            className="flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-canvas text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-[16px] font-bold text-ink">
              Hyderabad Fleet Analytics
            </h1>
            <p className="text-[12px] text-muted">
              Corridor speeds &amp; schedule health •{" "}
              {dataSource === "live_tgsrtc" ? "TGSRTC Live" : "Offline"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden rounded-full border border-line bg-subtle px-2.5 py-1 text-[11px] font-semibold text-muted sm:inline-block">
            {overview?.model_version ?? "hgb-v1"}
          </span>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={
              theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"
            }
            className="flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-canvas text-ink hover:bg-subtle"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>
        </div>
      </header>

      {/* Scrollable Body */}
      <main className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4 pb-8 md:px-8 md:py-6">
        <div className="mx-auto w-full max-w-5xl space-y-4">
          {/* 4 Compact KPI Cards */}
          <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4 md:gap-4">
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-card">
              <div className="flex items-center justify-between text-muted">
                <span className="text-xs font-medium">Active fleet</span>
                <Activity className="h-4 w-4 text-brand" />
              </div>
              <p className="mt-1.5 text-xl font-bold text-ink tabular-nums">
                {overview ? overview.active_buses : "—"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted">
                Verified GPS buses
              </p>
            </div>

            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-card">
              <div className="flex items-center justify-between text-muted">
                <span className="text-xs font-medium">Avg speed</span>
                <Gauge className="h-4 w-4 text-brand" />
              </div>
              <p className="mt-1.5 text-xl font-bold text-ink tabular-nums">
                {overview ? `${overview.avg_speed_kmh} km/h` : "—"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted">
                Baseline 24 km/h
              </p>
            </div>

            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-card">
              <div className="flex items-center justify-between text-muted">
                <span className="text-xs font-medium">On-time fleet</span>
                <CheckCircle2 className="h-4 w-4 text-live" />
              </div>
              <p className="mt-1.5 text-xl font-bold text-live tabular-nums">
                {overview ? `${overview.on_time_pct}%` : "—"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                {overview ? `${overview.delayed_pct}% delayed` : "Loading..."}
              </p>
            </div>

            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-card">
              <div className="flex items-center justify-between text-muted">
                <span className="text-xs font-medium">Logged snapshots</span>
                <Database className="h-4 w-4 text-delay" />
              </div>
              <p className="mt-1.5 text-xl font-bold text-ink tabular-nums">
                {overview ? overview.total_logged_snapshots.toLocaleString() : "—"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                MAE {overview ? `${overview.model_mae}m` : "—"} • R²{" "}
                {overview ? overview.model_r2 : "—"}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Hourly Corridor Speed & Delay AreaChart */}
            <section className="rounded-xl border border-line bg-surface p-4 shadow-card">
              <div className="mb-2">
                <h2 className="text-sm font-semibold text-ink">
                  Speed &amp; expected delay by hour
                </h2>
                <p className="text-xs text-muted">
                  24h IST trend (maroon = km/h, amber = delay min)
                </p>
              </div>
              {loading || !overview ? (
                <div className="flex h-52 items-center justify-center text-xs text-muted">
                  Loading corridor telemetry...
                </div>
              ) : (
                <CorridorSpeedDelayChart data={overview.hourly_trend} />
              )}
            </section>

            {/* Top Congested Routes BarChart */}
            <section className="rounded-xl border border-line bg-surface p-4 shadow-card">
              <div className="mb-2">
                <h2 className="text-sm font-semibold text-ink">
                  Top congested routes right now
                </h2>
                <p className="text-xs text-muted">
                  Estimated delay minutes by route
                </p>
              </div>
              {loading || !overview ? (
                <div className="flex h-48 items-center justify-center text-xs text-muted">
                  Loading route congestion...
                </div>
              ) : (
                <CongestedRoutesBarChart data={overview.top_delayed_routes} />
              )}
            </section>
          </div>

          {/* Top Fastest Corridors */}
          {overview && overview.top_fastest_corridors.length > 0 && (
            <section className="rounded-xl border border-line bg-surface p-4 shadow-card">
              <div className="mb-2.5 flex items-center gap-1.5">
                <Zap className="h-4 w-4 text-live" />
                <h2 className="text-sm font-semibold text-ink">
                  Fastest corridors now
                </h2>
              </div>
              <div className="space-y-2">
                {overview.top_fastest_corridors.map((item) => {
                  const { title } = formatRouteTitle(item.routeName);
                  return (
                    <button
                      key={`fast-${item.busId}`}
                      type="button"
                      onClick={() =>
                        router.push(`/bus/${encodeURIComponent(item.busId)}`)
                      }
                      className="flex min-h-[44px] w-full items-center justify-between rounded-xl border border-line bg-canvas px-3 py-2 text-left hover:bg-subtle"
                    >
                      <div className="flex min-w-0 items-center gap-2.5 pr-2">
                        <span className="shrink-0 rounded-md bg-brand px-2 py-0.5 text-xs font-bold text-white tabular-nums">
                          {item.routeNumber}
                        </span>
                        <span className="truncate text-xs font-medium text-ink">
                          {title}
                        </span>
                      </div>
                      <span className="shrink-0 text-xs font-bold text-live tabular-nums">
                        {item.speedKmh} km/h
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Update Delay Model Card */}
          <section className="rounded-xl border border-line bg-surface p-4 shadow-card">
            <div className="mb-3">
              <h2 className="text-sm font-semibold text-ink">
                Delay estimation model
              </h2>
              <p className="text-xs text-muted">
                Recalibrate corridor estimates from historical vehicle logs
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handleRetrain()}
              disabled={retraining}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-brand py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-hover disabled:opacity-60"
            >
              <RefreshCw
                className={`h-4 w-4 ${retraining ? "animate-spin" : ""}`}
              />
              <span>{retraining ? "Updating model..." : "Update delay model"}</span>
            </button>

            {retrainFeedback && (
              <p className="mt-2.5 text-center text-xs font-medium text-live tabular-nums">
                Updated on {retrainFeedback.sample_count} samples (
                {retrainFeedback.real_log_count} live logs) • MAE{" "}
                {retrainFeedback.mae} min • R² {retrainFeedback.r2}
              </p>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
