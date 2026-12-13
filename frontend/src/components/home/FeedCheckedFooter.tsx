"use client";

import { useState } from "react";
import { RefreshCw, WifiOff } from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { useSharedNow1s } from "@/lib/liveClock";
import { formatTickingAge } from "@/lib/liveLatency";

interface FeedCheckedFooterProps {
  lastFetchAtMs: number | null;
  isUpdatingFeed?: boolean;
  isOffline?: boolean;
  onCheckForUpdates?: () => void | Promise<void>;
}

/**
 * Displays the feed-poll clock ("Feed checked just now" / "Feed checked 8s ago")
 * cleanly separated from each bus's real GPS timestamp ("Position updated 2 min 10s ago"),
 * plus a compact "Offline · reconnecting" chip while offline and a manual
 * "Check for updates" icon button.
 */
export function FeedCheckedFooter({
  lastFetchAtMs,
  isUpdatingFeed = false,
  isOffline: isOfflineProp,
  onCheckForUpdates,
}: FeedCheckedFooterProps) {
  const transit = useTransit();
  const now1sMs = useSharedNow1s();
  const [checking, setChecking] = useState(false);

  const isOffline = isOfflineProp ?? transit.isOffline;
  const triggerCheck = onCheckForUpdates ?? transit.checkForUpdatesNow;

  const handleManualCheck = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await triggerCheck();
    } finally {
      setChecking(false);
    }
  };

  const checkedAgeSec =
    lastFetchAtMs !== null
      ? Math.max(0, Math.floor((now1sMs - lastFetchAtMs) / 1000))
      : null;

  const feedCheckedLabel =
    checkedAgeSec === null
      ? "Checking live feed…"
      : checkedAgeSec <= 3
        ? "Feed checked just now"
        : `Feed checked ${formatTickingAge(checkedAgeSec)}`;

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface px-4 py-1.5 text-[11px] text-muted tabular-nums">
      <div className="flex min-w-0 items-center gap-2">
        <span className="num-tick truncate" data-testid="feed-checked-label">
          {feedCheckedLabel}
        </span>
        {isOffline && (
          <span
            data-testid="offline-reconnecting-chip"
            className="inline-flex shrink-0 items-center gap-1 rounded-pill border border-delay/40 bg-delay/10 px-2 py-0.5 text-[10px] font-semibold text-delay"
          >
            <WifiOff className="h-3 w-3" />
            <span>Offline · reconnecting</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {(isUpdatingFeed || checking) && !isOffline && (
          <span className="text-[10px] font-medium text-muted">Syncing…</span>
        )}
        <button
          type="button"
          onClick={() => void handleManualCheck()}
          disabled={checking}
          aria-label="Check for updates"
          title="Check for updates"
          data-testid="check-for-updates-btn"
          className="group -my-2.5 -mr-2 inline-flex h-11 w-11 items-center justify-center rounded-full text-muted transition-colors hover:text-ink disabled:opacity-60"
        >
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-line bg-canvas transition-colors group-hover:bg-subtle">
            <RefreshCw
              className={`h-3 w-3 ${checking || isUpdatingFeed ? "animate-spin" : ""}`}
            />
          </span>
        </button>
      </div>
    </div>
  );
}
