import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { TransitProvider } from "@/context/TransitContext";
import { MapsProvider } from "@/components/map/MapsProvider";
import { PwaServiceWorker } from "@/components/pwa/PwaServiceWorker";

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
  const mapsApiKey = (
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ||
    process.env.GOOGLE_MAPS_API_KEY ||
    ""
  ).trim();
  const mapsMapId = (
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID ||
    process.env.GOOGLE_MAPS_MAP_ID ||
    "DEMO_MAP_ID"
  ).trim();

  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <body className="h-[100dvh] w-full overflow-hidden bg-canvas text-ink antialiased selection:bg-brand selection:text-white">
        <MapsProvider initialApiKey={mapsApiKey} initialMapId={mapsMapId}>
          <TransitProvider>
            <PwaServiceWorker />
            {/* Responsive shell: full-screen mobile (<768px) and full-bleed desktop (>=768px) */}
            <div className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-canvas">
              {children}
            </div>
          </TransitProvider>
        </MapsProvider>
      </body>
    </html>
  );
}
