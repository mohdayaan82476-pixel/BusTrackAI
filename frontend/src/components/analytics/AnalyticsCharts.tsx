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
          <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fill: "#94A3B8", fontSize: 10 }}
            tickLine={false}
            axisLine={{ stroke: "#2C2C2E" }}
            interval={3}
          />
          <YAxis
            tick={{ fill: "#94A3B8", fontSize: 10 }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0B0F14",
              borderColor: "#2C2C2E",
              borderRadius: "10px",
              fontSize: "12px",
              color: "#FFFFFF",
            }}
          />
          <Area
            type="monotone"
            dataKey="avg_speed_kmh"
            name="Avg Speed (km/h)"
            stroke="#10B981"
            strokeWidth={2}
            fill="#10B981"
            fillOpacity={0.18}
          />
          <Area
            type="monotone"
            dataKey="predicted_delay_mins"
            name="Predicted Delay (min)"
            stroke="#F59E0B"
            strokeWidth={2}
            fill="#F59E0B"
            fillOpacity={0.14}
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
    if (level === "High") return "#EF4444";
    if (level === "Moderate") return "#F59E0B";
    return "#10B981";
  };

  return (
    <div className="h-48 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={data}
          margin={{ top: 8, right: 8, left: -22, bottom: 0 }}
        >
          <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="routeNumber"
            tick={{ fill: "#E2E8F0", fontSize: 11, fontWeight: 600 }}
            tickLine={false}
            axisLine={{ stroke: "#2C2C2E" }}
          />
          <YAxis
            tick={{ fill: "#94A3B8", fontSize: 10 }}
            tickLine={false}
            axisLine={false}
            unit="m"
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0B0F14",
              borderColor: "#2C2C2E",
              borderRadius: "10px",
              fontSize: "12px",
              color: "#FFFFFF",
            }}
            formatter={(value) => [`${value} mins`, "Predicted Delay"]}
          />
          <Bar dataKey="predictedDelayMins" radius={[6, 6, 0, 0]} maxBarSize={38}>
            {data.map((entry) => (
              <Cell
                key={entry.busId}
                fill={barColor(entry.congestionLevel)}
              />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
