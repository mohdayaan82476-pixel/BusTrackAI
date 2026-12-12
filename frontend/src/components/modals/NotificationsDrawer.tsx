"use client";

import React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertTriangle, Bell, Bus, X } from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { formatStopName } from "@/lib/formatTransit";

interface NotificationsDrawerProps {
  open: boolean;
  onClose: () => void;
}

export function NotificationsDrawer({
  open,
  onClose,
}: NotificationsDrawerProps) {
  const { reports, notifiedBusIds, buses } = useTransit();

  const alertBuses = buses.filter((b) => notifiedBusIds.includes(b.id));

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 p-4 pt-16"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-2xl border border-line bg-surface p-4 shadow-float md:max-w-md"
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-brand" />
                <h3 className="text-sm font-semibold text-ink">
                  Transit alerts &amp; reports
                </h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close alerts"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="thin-scrollbar max-h-72 space-y-2.5 overflow-y-auto pr-1">
              {alertBuses.length === 0 && reports.length === 0 && (
                <p className="py-6 text-center text-xs text-muted">
                  No active bus alerts or rider reports right now.
                </p>
              )}

              {alertBuses.map((bus) => (
                <div
                  key={`alert-${bus.id}`}
                  className="flex items-center justify-between rounded-xl border border-line bg-canvas px-3 py-2.5"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-tint text-brand">
                      <Bus className="h-4 w-4" />
                    </div>
                    <div>
                      <p className="text-xs font-semibold text-ink">
                        Arrival alert • Bus {bus.routeNumber}
                      </p>
                      <p className="text-[11px] text-muted tabular-nums">
                        {bus.etaMinutes === null
                          ? `ETA — · ${formatStopName(bus.nextStop)}`
                          : `${bus.etaMinutes} min away from ${formatStopName(bus.nextStop)}`}
                      </p>
                    </div>
                  </div>
                  <span className="rounded-full bg-subtle px-2 py-0.5 text-[11px] font-semibold text-live">
                    Active
                  </span>
                </div>
              ))}

              {reports.slice(0, 5).map((rep) => (
                <div
                  key={rep.id}
                  className="flex items-start gap-2.5 rounded-xl border border-line bg-canvas px-3 py-2.5"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-delay" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-ink">
                      Route {rep.routeNumber} •{" "}
                      <span className="capitalize">
                        {rep.issueType.replace("_", " ")}
                      </span>
                    </p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {rep.comment || "Reported by nearby commuter"}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
