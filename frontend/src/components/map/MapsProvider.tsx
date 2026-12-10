"use client";

import React from "react";
import { APIProvider } from "@vis.gl/react-google-maps";

const GOOGLE_MAPS_KEY =
  process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim() || "";

export function isUsableGoogleMapsKey(key = GOOGLE_MAPS_KEY): boolean {
  return (
    key.length > 10 &&
    !key.includes("your_google_maps_api_key") &&
    !key.includes("YOUR_")
  );
}

export function MapsProvider({ children }: { children: React.ReactNode }) {
  if (!isUsableGoogleMapsKey(GOOGLE_MAPS_KEY)) {
    return <>{children}</>;
  }

  return (
    <APIProvider apiKey={GOOGLE_MAPS_KEY} version="weekly">
      {children}
    </APIProvider>
  );
}
