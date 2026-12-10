"use client";

import React, { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  Clock,
  Snowflake,
  Users,
  Wrench,
  X,
  CheckCircle2,
} from "lucide-react";
import { BusTelemetry, ReportIssueType } from "@/types/transit";
import { useTransit } from "@/context/TransitContext";
import { HorizontalScrollStrip } from "@/components/ui/HorizontalScrollStrip";

interface ReportIssueModalProps {
  open: boolean;
  onClose: () => void;
  defaultBusId?: string | null;
}

const ISSUE_OPTIONS: {
  type: ReportIssueType;
  label: string;
  sub: string;
  icon: React.ComponentType<{ className?: string }>;
  accent: string;
}[] = [
  {
    type: "overcrowded",
    label: "Overcrowded",
    sub: "Standing room full",
    icon: Users,
    accent: "text-[#F59E0B]",
  },
  {
    type: "breakdown",
    label: "Breakdown",
    sub: "Bus halted on route",
    icon: Wrench,
    accent: "text-[#EF4444]",
  },
  {
    type: "ac_issue",
    label: "AC Issue",
    sub: "Cooling not working",
    icon: Snowflake,
    accent: "text-[#A1A1AA]",
  },
  {
    type: "delay",
    label: "Delay",
    sub: "Heavy corridor traffic",
    icon: Clock,
    accent: "text-[#F59E0B]",
  },
];

export function ReportIssueModal({
  open,
  onClose,
  defaultBusId,
}: ReportIssueModalProps) {
  const { buses, addReport } = useTransit();
  const [selectedBusId, setSelectedBusId] = useState<string>(
    defaultBusId || buses[0]?.id || "218"
  );
  const [issueType, setIssueType] = useState<ReportIssueType>("overcrowded");
  const [comment, setComment] = useState("");
  const [submitted, setSubmitted] = useState(false);

  const activeBus: BusTelemetry | undefined =
    buses.find((b) => b.id === selectedBusId) ?? buses[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBus) return;
    await addReport({
      busId: activeBus.id,
      routeNumber: activeBus.routeNumber,
      issueType,
      comment: comment.trim() || undefined,
    });
    setSubmitted(true);
    setTimeout(() => {
      setSubmitted(false);
      setComment("");
      onClose();
    }, 1100);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="absolute inset-0 z-50 flex items-end bg-black/70 backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 28, stiffness: 320 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-t-2xl border-t border-[#2C2C2E] bg-[#1C1C1E] p-5 pb-7"
          >
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-[#2C2C2E]" />

            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-[#F59E0B]" />
                <h2 className="text-base font-semibold text-white">
                  Report Bus Issue
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1.5 text-[#A1A1AA] hover:bg-[#2C2C2E] hover:text-white"
                aria-label="Close report modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {submitted ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <CheckCircle2 className="mb-3 h-10 w-10 text-[#10B981]" />
                <p className="text-base font-semibold text-white">
                  Report Shared with Riders
                </p>
                <p className="mt-1 text-sm text-[#A1A1AA]">
                  Live status updated for Route {activeBus?.routeNumber}.
                </p>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                {/* Bus selector */}
                <div>
                  <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-[#A1A1AA]">
                    Select Bus
                  </label>
                  <HorizontalScrollStrip
                    ariaLabel="Select Bus Strip"
                    scrollStep={160}
                    showArrows={true}
                    className="gap-2 pb-1"
                  >
                    {buses.map((bus) => {
                      const active = bus.id === activeBus?.id;
                      return (
                        <button
                          key={bus.id}
                          type="button"
                          onClick={() => setSelectedBusId(bus.id)}
                          className={`shrink-0 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                            active
                              ? "border-[#10B981] bg-[#10B981] text-[#09090B]"
                              : "border-[#2C2C2E] bg-[#121212] text-white hover:border-[#3F3F46]"
                          }`}
                        >
                          {bus.routeNumber}
                        </button>
                      );
                    })}
                  </HorizontalScrollStrip>
                </div>

                {/* 2x2 Issue selector */}
                <div className="grid grid-cols-2 gap-2.5">
                  {ISSUE_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const active = issueType === opt.type;
                    return (
                      <button
                        key={opt.type}
                        type="button"
                        onClick={() => setIssueType(opt.type)}
                        className={`flex flex-col items-start rounded-xl border p-3 text-left transition-colors ${
                          active
                            ? "border-[#10B981] bg-[#121212]"
                            : "border-[#2C2C2E] bg-[#121212] hover:border-[#3F3F46]"
                        }`}
                      >
                        <Icon className={`mb-2 h-5 w-5 ${opt.accent}`} />
                        <span className="text-sm font-semibold text-white">
                          {opt.label}
                        </span>
                        <span className="text-[11px] text-[#A1A1AA]">
                          {opt.sub}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Optional note */}
                <input
                  type="text"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="Optional note (e.g., stuck near Ameerpet Metro)"
                  className="w-full rounded-xl border border-[#2C2C2E] bg-[#121212] px-3.5 py-2.5 text-sm text-white placeholder:text-[#A1A1AA] focus:border-[#10B981] focus:outline-none"
                />

                <button
                  type="submit"
                  className="w-full rounded-xl bg-[#10B981] py-3.5 text-sm font-bold text-[#09090B] transition-opacity hover:opacity-95 active:scale-[0.99]"
                >
                  Submit Report
                </button>
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
