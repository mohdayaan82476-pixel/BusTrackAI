"use client";

import React from "react";
import { Map, Compass, Star, Settings } from "lucide-react";

export type HomeTab = "map" | "routes" | "favorites" | "settings";

interface BottomNavProps {
  activeTab: HomeTab;
  onChangeTab: (tab: HomeTab) => void;
}

const TABS: { id: HomeTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: "map", label: "Map", icon: Map },
  { id: "routes", label: "Routes", icon: Compass },
  { id: "favorites", label: "Favorites", icon: Star },
  { id: "settings", label: "Settings", icon: Settings },
];

export function BottomNav({ activeTab, onChangeTab }: BottomNavProps) {
  return (
    <nav
      aria-label="Primary navigation"
      className="z-40 flex w-full shrink-0 items-center justify-around border-t border-[#2C2C2E] bg-[#121212] px-3 pt-2 pb-2"
    >
      {TABS.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => onChangeTab(tab.id)}
            className={`flex flex-col items-center justify-center rounded-2xl px-4 py-1.5 transition-all duration-150 active:scale-95 ${
              isActive
                ? "bg-[#10B981] text-[#09090B]"
                : "text-[#A1A1AA] hover:text-white"
            }`}
          >
            <Icon className="h-5 w-5" />
            <span className="mt-0.5 text-[11px] font-semibold leading-tight">
              {tab.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
