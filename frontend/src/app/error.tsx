"use client";


import { RefreshCw } from "lucide-react";

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex h-full min-h-[300px] w-full flex-col items-center justify-center bg-canvas px-6 text-center">
      <div className="max-w-sm rounded-card border border-line bg-surface p-5 shadow-card">
        <h2 className="text-[16px] font-bold text-ink">
          Something interrupted the live view
        </h2>
        <p className="mt-1.5 text-[12px] text-muted">
          {error?.message || "A temporary rendering error occurred."}
        </p>
        <button
          type="button"
          onClick={() => reset()}
          className="mt-4 inline-flex items-center gap-1.5 rounded-chip bg-brand px-4 py-2 text-[12px] font-semibold text-white transition-opacity hover:opacity-90"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>Reload view</span>
        </button>
      </div>
    </div>
  );
}
