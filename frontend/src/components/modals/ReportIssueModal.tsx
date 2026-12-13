"use client";

import React, { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Snowflake,
  Users,
  Wrench,
  X,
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
    accent: "text-delay",
  },
  {
    type: "breakdown",
    label: "Breakdown",
    sub: "Bus halted on route",
    icon: Wrench,
    accent: "text-heavy",
  },
  {
    type: "ac_issue",
    label: "AC Issue",
    sub: "Cooling not working",
    icon: Snowflake,
    accent: "text-muted",
  },
  {
    type: "delay",
    label: "Delay",
    sub: "Heavy corridor traffic",
    icon: Clock,
    accent: "text-delay",
  },
];

export function ReportIssueModal({
  open,
  onClose,
  defaultBusId,
}: ReportIssueModalProps) {
  const { buses, addReport } = useTransit();
  const [selectedBusId, setSelectedBusId] = useState<string>(
    defaultBusId || buses[0]?.id || ""
  );
  const [issueType, setIssueType] = useState<ReportIssueType>("overcrowded");
  const [comment, setComment] = useState("");
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (defaultBusId) {
      setSelectedBusId(defaultBusId);
    } else if (buses[0]?.id) {
      setSelectedBusId(buses[0].id);
    }
  }, [open, defaultBusId, buses]);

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
          className="fixed inset-0 z-50 flex items-end bg-black/45 md:items-center md:justify-center md:p-4"
          onClick={onClose}
        >
          <motion.div
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 28, stiffness: 320 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-t-2xl border-t border-line bg-surface p-5 pb-7 shadow-float md:max-w-md md:rounded-2xl md:border"
          >
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line md:hidden" />

            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-delay" />
                <h2 className="text-base font-semibold text-ink">
                  Report bus issue
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="-mr-1.5 flex h-11 w-11 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink"
                aria-label="Close report modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {submitted ? (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <CheckCircle2 className="mb-3 h-10 w-10 text-live" />
                <p className="text-base font-semibold text-ink">
                  Report shared with riders
                </p>
                <p className="mt-1 text-sm text-muted">
                  Updated status for Route {activeBus?.routeNumber}.
                </p>
              </div>
            ) : buses.length === 0 ? (
              <div className="rounded-xl border border-line bg-canvas p-4 text-center text-xs text-muted">
                No verified live buses are currently available to report.
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-muted">
                    Select bus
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
                          className={`min-h-[36px] shrink-0 rounded-lg border px-3 py-1.5 text-xs font-semibold tabular-nums transition-colors ${
                            active
                              ? "border-brand bg-brand text-white"
                              : "border-line bg-canvas text-ink hover:bg-subtle"
                          }`}
                        >
                          {bus.routeNumber}
                        </button>
                      );
                    })}
                  </HorizontalScrollStrip>
                </div>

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
                            ? "border-brand bg-brand-tint"
                            : "border-line bg-canvas hover:bg-subtle"
                        }`}
                      >
                        <Icon className={`mb-2 h-5 w-5 ${opt.accent}`} />
                        <span className="text-sm font-semibold text-ink">
                          {opt.label}
                        </span>
                        <span className="text-[11px] text-muted">{opt.sub}</span>
                      </button>
                    );
                  })}
                </div>

                <input
                  type="text"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="Optional note (e.g., stuck near Ameerpet)"
                  className="w-full rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-sm text-ink placeholder:text-muted focus:border-brand focus:outline-none"
                />

                <button
                  type="submit"
                  className="min-h-[44px] w-full rounded-xl bg-brand py-3 text-sm font-semibold text-white transition-colors hover:bg-brand-hover"
                >
                  Submit report
                </button>
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
