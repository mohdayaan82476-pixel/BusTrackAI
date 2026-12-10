import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { TransitProvider } from "@/context/TransitContext";
import { MapsProvider } from "@/components/map/MapsProvider";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SmartBus AI — Hyderabad Live TGSRTC Tracker",
  description:
    "Real-time Hyderabad TGSRTC bus tracking, ETA prediction, and multilingual voice transit assistant.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  themeColor: "#121212",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`dark ${inter.variable}`} suppressHydrationWarning>
      <body className="h-[100dvh] overflow-hidden bg-[#0A0A0B] text-white antialiased selection:bg-[#10B981] selection:text-[#121212]">
        <MapsProvider>
          <TransitProvider>
            {/* Mobile-first app shell: full-screen 100dvh on mobile, centered 430px shell on desktop */}
            <div className="relative mx-auto flex h-[100dvh] w-full max-w-[430px] flex-col overflow-hidden bg-[#121212] sm:max-h-[932px] sm:border-x sm:border-[#2C2C2E]">
              {children}
            </div>
          </TransitProvider>
        </MapsProvider>
      </body>
    </html>
  );
}
