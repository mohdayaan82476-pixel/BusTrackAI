import Link from "next/link";
import { Bus, ArrowLeft } from "lucide-react";

export default function NotFoundPage() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-[#121212] px-6 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-[#2C2C2E] bg-[#1C1C1E] text-[#10B981]">
        <Bus className="h-6 w-6" />
      </div>
      <h1 className="text-lg font-bold text-white">Route Not Found</h1>
      <p className="mt-1.5 text-xs text-[#A1A1AA]">
        That SmartBus page doesn&apos;t exist. Return to the live Hyderabad transit map.
      </p>
      <Link
        href="/"
        className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#10B981] px-4 py-2.5 text-sm font-bold text-[#09090B] hover:opacity-95"
      >
        <ArrowLeft className="h-4 w-4" />
        <span>Back to Live Map</span>
      </Link>
    </div>
  );
}
