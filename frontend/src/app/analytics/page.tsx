"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  Brain,
  CheckCircle2,
  Database,
  Gauge,
  RefreshCw,
  Zap,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { fetchAnalyticsOverview, retrainDelayModel } from "@/lib/api";
import { AnalyticsOverview, RetrainResult } from "@/types/transit";
import {
  CongestedRoutesBarChart,
  CorridorSpeedDelayChart,
} from "@/components/analytics/AnalyticsCharts";

export default function AnalyticsPage() {
  const router = useRouter();
  const { buses, dataSource } = useTransit();
  const [overview, setOverview] = useState<AnalyticsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [retraining, setRetraining] = useState(false);
  const [retrainFeedback, setRetrainFeedback] = useState<RetrainResult | null>(
    null
  );

  const loadOverview = useCallback(async () => {
    const data = await fetchAnalyticsOverview(buses);
    setOverview(data);
    setLoading(false);
  }, [buses]);

  useEffect(() => {
    void loadOverview();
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
    <div className="flex h-full w-full flex-col overflow-hidden bg-[#0B0F14]">
      {/* Header */}
      <header className="flex shrink-0 items-center justify-between border-b border-[#2C2C2E] bg-[#0B0F14] px-4 py-3">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => router.push("/")}
            aria-label="Back to Home Map"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-[#2C2C2E] bg-zinc-950 text-white hover:bg-[#1C1C1E]"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-[15px] font-bold text-white">
              Transit Analytics
            </h1>
            <p className="text-[11px] text-[#A1A1AA]">
              ML Delay Engine •{" "}
              {dataSource === "live_tgsrtc" ? "Live TGSRTC" : "Hyderabad Fleet"}
            </p>
          </div>
        </div>

        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-[#10B981]">
          <Brain className="h-3 w-3" />
          {overview?.model_version ?? "hgb-v1"}
        </span>
      </header>

      {/* Scrollable Body */}
      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4 pb-8">
        {/* 4 Compact KPI Cards */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
            <div className="flex items-center justify-between text-[#A1A1AA]">
              <span className="text-[11px] font-medium">Active Fleet</span>
              <Activity className="h-3.5 w-3.5 text-[#10B981]" />
            </div>
            <p className="mt-1.5 text-xl font-bold text-white">
              {overview ? overview.active_buses : "—"}
            </p>
            <p className="mt-0.5 text-[10px] text-[#A1A1AA]">
              Hyderabad GPS buses
            </p>
          </div>

          <div className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
            <div className="flex items-center justify-between text-[#A1A1AA]">
              <span className="text-[11px] font-medium">Avg Speed</span>
              <Gauge className="h-3.5 w-3.5 text-[#10B981]" />
            </div>
            <p className="mt-1.5 text-xl font-bold text-white">
              {overview ? `${overview.avg_speed_kmh} km/h` : "—"}
            </p>
            <p className="mt-0.5 text-[10px] text-[#A1A1AA]">
              Corridor baseline 24 km/h
            </p>
          </div>

          <div className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
            <div className="flex items-center justify-between text-[#A1A1AA]">
              <span className="text-[11px] font-medium">On-Time Fleet</span>
              <CheckCircle2 className="h-3.5 w-3.5 text-[#10B981]" />
            </div>
            <p className="mt-1.5 text-xl font-bold text-[#10B981]">
              {overview ? `${overview.on_time_pct}%` : "—"}
            </p>
            <p className="mt-0.5 text-[10px] text-[#A1A1AA]">
              {overview ? `${overview.delayed_pct}% experiencing delay` : "Loading..."}
            </p>
          </div>

          <div className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
            <div className="flex items-center justify-between text-[#A1A1AA]">
              <span className="text-[11px] font-medium">Logged Snapshots</span>
              <Database className="h-3.5 w-3.5 text-[#F59E0B]" />
            </div>
            <p className="mt-1.5 text-xl font-bold text-white">
              {overview ? overview.total_logged_snapshots.toLocaleString() : "—"}
            </p>
            <p className="mt-0.5 text-[10px] text-[#A1A1AA]">
              MAE {overview ? `${overview.model_mae}m` : "—"} • R²{" "}
              {overview ? overview.model_r2 : "—"}
            </p>
          </div>
        </div>

        {/* Hourly Corridor Speed & Delay AreaChart */}
        <section className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Speed &amp; Predicted Delay by Hour
              </h2>
              <p className="text-[11px] text-[#A1A1AA]">
                24h IST corridor trend (emerald = km/h, amber = delay min)
              </p>
            </div>
          </div>
          {loading || !overview ? (
            <div className="flex h-52 items-center justify-center text-xs text-[#A1A1AA]">
              Loading corridor telemetry...
            </div>
          ) : (
            <CorridorSpeedDelayChart data={overview.hourly_trend} />
          )}
        </section>

        {/* Top Congested Routes BarChart */}
        <section className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
          <div className="mb-2">
            <h2 className="text-sm font-semibold text-white">
              Top Congested Routes Right Now
            </h2>
            <p className="text-[11px] text-[#A1A1AA]">
              ML-predicted delay minutes by route number
            </p>
          </div>
          {loading || !overview ? (
            <div className="flex h-48 items-center justify-center text-xs text-[#A1A1AA]">
              Loading route congestion...
            </div>
          ) : (
            <CongestedRoutesBarChart data={overview.top_delayed_routes} />
          )}
        </section>

        {/* Top Fastest Corridors */}
        {overview && overview.top_fastest_corridors.length > 0 && (
          <section className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-3.5">
            <div className="mb-2.5 flex items-center gap-1.5">
              <Zap className="h-4 w-4 text-[#10B981]" />
              <h2 className="text-sm font-semibold text-white">
                Fastest Corridors Now
              </h2>
            </div>
            <div className="space-y-2">
              {overview.top_fastest_corridors.map((item) => (
                <button
                  key={`fast-${item.busId}`}
                  type="button"
                  onClick={() =>
                    router.push(`/bus/${encodeURIComponent(item.busId)}`)
                  }
                  className="flex w-full items-center justify-between rounded-lg border border-[#2C2C2E] bg-[#0B0F14] px-3 py-2 text-left hover:border-[#10B981]"
                >
                  <div className="flex min-w-0 items-center gap-2 pr-2">
                    <span className="shrink-0 rounded bg-[#10B981] px-2 py-0.5 text-[11px] font-bold text-[#09090B]">
                      {item.routeNumber}
                    </span>
                    <span className="truncate text-xs text-white">
                      {item.routeName}
                    </span>
                  </div>
                  <span className="shrink-0 text-xs font-bold text-[#10B981]">
                    {item.speedKmh} km/h
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Retrain ML Model Card */}
        <section className="rounded-xl border border-[#2C2C2E] bg-zinc-950 p-4">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Delay Prediction Model
              </h2>
              <p className="text-[11px] text-[#A1A1AA]">
                HistGradientBoosting trained on live vehicle_logs
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleRetrain()}
            disabled={retraining}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#10B981] py-3 text-sm font-bold text-[#09090B] transition-opacity hover:opacity-95 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-4 w-4 ${retraining ? "animate-spin" : ""}`}
            />
            <span>{retraining ? "Retraining Model..." : "Retrain ML Model"}</span>
          </button>

          {retrainFeedback && (
            <p className="mt-2.5 text-center text-xs font-medium text-[#10B981]">
              Retrained on {retrainFeedback.sample_count} samples (
              {retrainFeedback.real_log_count} live logs) • MAE{" "}
              {retrainFeedback.mae} mins • R² {retrainFeedback.r2}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}
