"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useTransit } from "@/context/TransitContext";

export default function BusIndexRedirectPage() {
  const router = useRouter();
  const { buses, selectedBusId, loadingLiveFeed } = useTransit();

  useEffect(() => {
    if (loadingLiveFeed) return;
    const targetId = selectedBusId || buses[0]?.id;
    if (targetId) {
      router.replace(`/bus/${encodeURIComponent(targetId)}`);
    } else {
      router.replace("/");
    }
  }, [buses, selectedBusId, loadingLiveFeed, router]);

  return (
    <div className="flex h-full w-full items-center justify-center bg-canvas text-xs font-medium text-muted">
      Loading live bus tracker...
    </div>
  );
}
