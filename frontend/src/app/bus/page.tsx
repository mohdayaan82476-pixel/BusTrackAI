"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useTransit } from "@/context/TransitContext";

export default function BusIndexRedirectPage() {
  const router = useRouter();
  const { buses, selectedBusId } = useTransit();

  useEffect(() => {
    const targetId = selectedBusId || buses[0]?.id || "5A";
    router.replace(`/bus/${encodeURIComponent(targetId)}`);
  }, [buses, selectedBusId, router]);

  return (
    <div className="flex h-full w-full items-center justify-center bg-[#121212] text-xs font-medium text-[#A1A1AA]">
      Loading live bus tracker...
    </div>
  );
}
