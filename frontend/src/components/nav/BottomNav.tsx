"use client";

import React from "react";
import { useRouter } from "next/navigation";
import { BarChart3, Compass, Map, Star, User } from "lucide-react";

export type HomeTab = "map" | "routes" | "favorites" | "settings";

interface BottomNavProps {
  activeTab: HomeTab;
  onChangeTab: (tab: HomeTab) => void;
  variant?: "mobile" | "desktop-rail";
}

export function BottomNav({
  activeTab,
  onChangeTab,
  variant = "mobile",
}: BottomNavProps) {
  const router = useRouter();

  if (variant === "desktop-rail") {
    const railItems: {
      id: HomeTab | "analytics";
      label: string;
      icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
    }[] = [
      { id: "map", label: "Map", icon: Map },
      { id: "routes", label: "Routes", icon: Compass },
      { id: "favorites", label: "Favorites", icon: Star },
      { id: "analytics", label: "Stats", icon: BarChart3 },
      { id: "settings", label: "Profile", icon: User },
    ];

    return (
      <nav
        aria-label="Primary navigation"
        className="hidden shrink-0 flex-col items-center gap-2 border-r border-line bg-surface px-2 py-3 md:flex md:w-[68px]"
      >
        {railItems.map((tab) => {
          const Icon = tab.icon;
          const isActive = tab.id !== "analytics" && activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                if (tab.id === "analytics") {
                  router.push("/analytics");
                } else {
                  onChangeTab(tab.id);
                }
              }}
              aria-label={tab.label}
              title={tab.label}
              className={`flex min-h-[52px] w-full flex-col items-center justify-center gap-1 rounded-card px-1 py-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                isActive
                  ? "bg-brand-tint text-brand"
                  : "text-muted hover:bg-subtle hover:text-ink"
              }`}
            >
              <Icon className="h-6 w-6" strokeWidth={1.75} />
              <span className="text-[11px] font-medium leading-none">
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
    );
  }

  const mobileItems: {
    id: HomeTab;
    label: string;
    icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  }[] = [
    { id: "map", label: "Map", icon: Map },
    { id: "routes", label: "Routes", icon: Compass },
    { id: "favorites", label: "Favorites", icon: Star },
    { id: "settings", label: "Profile", icon: User },
  ];

  return (
    <nav
      aria-label="Primary navigation"
      className="relative z-40 grid w-full shrink-0 grid-cols-4 border-t border-line bg-surface px-2 py-1"
    >
      {mobileItems.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => onChangeTab(tab.id)}
            className={`flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-card px-1 py-1.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
              isActive
                ? "text-brand"
                : "text-muted hover:bg-subtle hover:text-ink"
            }`}
          >
            <Icon className="h-6 w-6" strokeWidth={1.75} />
            <span className="text-[11px] font-medium leading-tight">
              {tab.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
