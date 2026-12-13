import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { TransitProvider } from "@/context/TransitContext";
import { MapsProvider } from "@/components/map/MapsProvider";
import { PwaServiceWorker } from "@/components/pwa/PwaServiceWorker";
import {
  resolveServerGoogleMapsApiKey,
  resolveServerGoogleMapsMapId,
} from "@/lib/mapsConfig";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SmartBus — Hyderabad Live TGSRTC Tracker",
  description:
    "Live Hyderabad TGSRTC bus tracking, Pushpak airport routes, and stop timelines.",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "SmartBus",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  themeColor: "#F8F9FA",
};

export const dynamic = "force-dynamic";

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const mapsApiKey = resolveServerGoogleMapsApiKey();
  const mapsMapId = resolveServerGoogleMapsMapId();

  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <body className="flex h-[100dvh] w-full flex-col overflow-hidden bg-canvas text-ink antialiased selection:bg-brand selection:text-white">
        <MapsProvider initialApiKey={mapsApiKey} initialMapId={mapsMapId}>
          <TransitProvider>
            <PwaServiceWorker />
            {/* Responsive shell: full-screen mobile (<768px) and full-bleed desktop (>=768px) */}
            <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-canvas">
              {children}
            </div>
          </TransitProvider>
        </MapsProvider>
      </body>
    </html>
  );
}
