"use client";

import React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Bell, AlertTriangle, Bus, X } from "lucide-react";
import { useTransit } from "@/context/TransitContext";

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
          className="absolute inset-0 z-50 flex items-start justify-center bg-black/70 p-4 pt-16 backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-2xl border border-[#2C2C2E] bg-[#1C1C1E] p-4 shadow-xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-[#10B981]" />
                <h3 className="text-sm font-semibold text-white">
                  Live Transit Alerts
                </h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1 text-[#A1A1AA] hover:bg-[#2C2C2E] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-72 space-y-2.5 overflow-y-auto pr-1">
              {alertBuses.map((bus) => (
                <div
                  key={`alert-${bus.id}`}
                  className="flex items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#121212] px-3 py-2.5"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#10B981]/15 text-[#10B981]">
                      <Bus className="h-4 w-4" />
                    </div>
                    <div>
                      <p className="text-xs font-semibold text-white">
                        Arrival Alert Active • Bus {bus.routeNumber}
                      </p>
                      <p className="text-[11px] text-[#A1A1AA]">
                        {bus.etaMinutes} mins away from {bus.nextStop}
                      </p>
                    </div>
                  </div>
                  <span className="rounded-full bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold text-[#10B981]">
                    Active
                  </span>
                </div>
              ))}

              {reports.slice(0, 5).map((rep) => (
                <div
                  key={rep.id}
                  className="flex items-start gap-2.5 rounded-xl border border-[#2C2C2E] bg-[#121212] px-3 py-2.5"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F59E0B]" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-white">
                      Route {rep.routeNumber} •{" "}
                      <span className="capitalize">
                        {rep.issueType.replace("_", " ")}
                      </span>
                    </p>
                    <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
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
