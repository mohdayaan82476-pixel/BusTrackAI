import Link from "next/link";
import { Bus, ArrowLeft } from "lucide-react";

export default function NotFoundPage() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-canvas px-6 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl border border-line bg-surface text-brand shadow-card">
        <Bus className="h-6 w-6" />
      </div>
      <h1 className="text-lg font-bold text-ink">Route Not Found</h1>
      <p className="mt-1.5 text-xs text-muted">
        That SmartBus page doesn&apos;t exist. Return to the live Hyderabad
        transit map.
      </p>
      <Link
        href="/"
        className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-brand-hover"
      >
        <ArrowLeft className="h-4 w-4" />
        <span>Back to Live Map</span>
      </Link>
    </div>
  );
}
