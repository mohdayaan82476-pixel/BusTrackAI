"use client";

import React from "react";
import { ServiceFilterChip } from "@/types/transit";

interface ServiceFilterChipsProps {
  activeFilter: ServiceFilterChip;
  onSelectFilter: (filter: ServiceFilterChip) => void;
  counts: {
    city: number;
    pushpak: number;
    intercity: number;
  };
}

export function ServiceFilterChips({
  activeFilter,
  onSelectFilter,
  counts,
}: ServiceFilterChipsProps) {
  const tabs: {
    id: ServiceFilterChip;
    label: string;
    count: number;
  }[] = [
    { id: "city", label: "City", count: counts.city },
    { id: "pushpak", label: "Airport", count: counts.pushpak },
    { id: "intercity", label: "Intercity", count: counts.intercity },
  ];

  return (
    <div
      role="tablist"
      aria-label="Service category filter"
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
      className="scrollbar-none flex items-center gap-3 overflow-x-auto py-1"
    >
      {tabs.map((tab) => {
        const active = activeFilter === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelectFilter(tab.id)}
            className={`relative inline-flex h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-pill border px-3.5 text-[13px] font-semibold transition-colors before:absolute before:-inset-y-1 before:inset-x-0 before:content-[''] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
              active
                ? "border-brand bg-brand text-white"
                : "border-line bg-surface text-ink hover:bg-subtle"
            }`}
          >
            <span>{tab.label}</span>
            <span
              className={`inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-[11px] font-bold leading-none tabular-nums ${
                active
                  ? "bg-white/20 text-white"
                  : "bg-subtle text-muted"
              }`}
            >
              {tab.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}
