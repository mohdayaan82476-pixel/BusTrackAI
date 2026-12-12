"use client";

import React from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { HourlyTrendPoint, RouteCongestionOut } from "@/types/transit";

interface SpeedDelayChartProps {
  data: HourlyTrendPoint[];
}

export function CorridorSpeedDelayChart({ data }: SpeedDelayChartProps) {
  return (
    <div className="h-52 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart
          data={data}
          margin={{ top: 8, right: 8, left: -22, bottom: 0 }}
        >
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fill: "var(--text-secondary)", fontSize: 10 }}
            tickLine={false}
            axisLine={{ stroke: "var(--border)" }}
            interval={3}
          />
          <YAxis
            tick={{ fill: "var(--text-secondary)", fontSize: 10 }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border)",
              borderRadius: "10px",
              fontSize: "12px",
              color: "var(--text-primary)",
            }}
          />
          <Area
            type="monotone"
            dataKey="avg_speed_kmh"
            name="Avg Speed (km/h)"
            stroke="#B91C1C"
            strokeWidth={2}
            fill="#B91C1C"
            fillOpacity={0.14}
          />
          <Area
            type="monotone"
            dataKey="predicted_delay_mins"
            name="Expected Delay (min)"
            stroke="#D97706"
            strokeWidth={2}
            fill="#D97706"
            fillOpacity={0.12}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

interface CongestedRoutesChartProps {
  data: RouteCongestionOut[];
}

export function CongestedRoutesBarChart({ data }: CongestedRoutesChartProps) {
  const barColor = (level: RouteCongestionOut["congestionLevel"]) => {
    if (level === "High") return "#DC2626";
    if (level === "Moderate") return "#D97706";
    return "#15803D";
  };

  return (
    <div className="h-48 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={data}
          margin={{ top: 8, right: 8, left: -22, bottom: 0 }}
        >
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="routeNumber"
            tick={{ fill: "var(--text-primary)", fontSize: 11, fontWeight: 600 }}
            tickLine={false}
            axisLine={{ stroke: "var(--border)" }}
          />
          <YAxis
            tick={{ fill: "var(--text-secondary)", fontSize: 10 }}
            tickLine={false}
            axisLine={false}
            unit="m"
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border)",
              borderRadius: "10px",
              fontSize: "12px",
              color: "var(--text-primary)",
            }}
            formatter={(value) => [`${value} min`, "Estimated Delay"]}
          />
          <Bar dataKey="predictedDelayMins" radius={[6, 6, 0, 0]} maxBarSize={38}>
            {data.map((entry) => (
              <Cell key={entry.busId} fill={barColor(entry.congestionLevel)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
