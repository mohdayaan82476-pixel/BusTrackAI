"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowRight,
  Clock,
  Keyboard,
  Mic,
  Navigation,
  Send,
  X,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { queryVoiceAssistant } from "@/lib/api";
import { VoiceChatMessage, VoiceLanguage } from "@/types/transit";
import { SmartBusMap } from "@/components/map/SmartBusMap";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const LANGUAGES: VoiceLanguage[] = ["EN", "TE", "HI"];

const SPEECH_LOCALE: Record<VoiceLanguage, string> = {
  EN: "en-IN",
  TE: "te-IN",
  HI: "hi-IN",
};

const WAVEFORM_BARS = [
  { min: 10, max: 20, delay: 0 },
  { min: 14, max: 30, delay: 0.1 },
  { min: 18, max: 34, delay: 0.2 },
  { min: 14, max: 28, delay: 0.15 },
  { min: 10, max: 22, delay: 0.05 },
];

export function VoiceAssistantOverlay() {
  const router = useRouter();
  const {
    voiceOpen,
    setVoiceOpen,
    voiceLanguage,
    setVoiceLanguage,
    buses,
    settings,
  } = useTransit();

  const bus5A = buses.find((b) => b.id === "5A") ?? buses[1] ?? buses[0];

  const [isListening, setIsListening] = useState(true);
  const [showKeyboard, setShowKeyboard] = useState(false);
  const [textInput, setTextInput] = useState("");
  const [messages, setMessages] = useState<VoiceChatMessage[]>(() => [
    {
      id: "seed-user",
      role: "user",
      text: "When will the next bus to Karimnagar arrive?",
      timestamp: "Now",
    },
    {
      id: "seed-assistant",
      role: "assistant",
      text: "The next bus (5A) arrives in 12 mins. It's 2.5 km away.",
      timestamp: "Now",
      matchedBus: {
        ...bus5A,
        etaMinutes: 12,
        distanceKm: 2.5,
      },
    },
  ]);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, voiceOpen]);

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
    };
  }, []);

  const handleSubmitQuery = async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;

    const userMsg: VoiceChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      text: trimmed,
      timestamp: "Just now",
    };

    setMessages((prev) => [...prev, userMsg]);
    setTextInput("");

    const result = await queryVoiceAssistant(
      { query: trimmed, language: voiceLanguage },
      buses
    );

    const assistantMsg: VoiceChatMessage = {
      id: `a-${Date.now()}`,
      role: "assistant",
      text: result.response,
      timestamp: "Just now",
      matchedBus: result.matchedBus,
    };

    setMessages((prev) => [...prev, assistantMsg]);

    if (
      settings.voiceAudioReply &&
      typeof window !== "undefined" &&
      "speechSynthesis" in window
    ) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(result.response);
        utter.lang = SPEECH_LOCALE[voiceLanguage];
        window.speechSynthesis.speak(utter);
      } catch {
        // Ignore synthesis unavailability
      }
    }
  };

  const toggleMicListening = () => {
    if (typeof window === "undefined") {
      setIsListening((prev) => !prev);
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;

    if (!SpeechRec) {
      setIsListening((prev) => !prev);
      setShowKeyboard(true);
      return;
    }

    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
      return;
    }

    try {
      const rec = new SpeechRec();
      rec.lang = SPEECH_LOCALE[voiceLanguage];
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript;
        if (transcript) {
          void handleSubmitQuery(transcript);
        }
      };
      rec.onerror = () => {
        setIsListening(false);
      };
      rec.onend = () => {
        setIsListening(false);
      };
      recognitionRef.current = rec;
      rec.start();
      setIsListening(true);
    } catch {
      setIsListening((prev) => !prev);
    }
  };

  const handleTrackLive = (busId: string) => {
    setVoiceOpen(false);
    router.push(`/bus/${encodeURIComponent(busId)}`);
  };

  return (
    <AnimatePresence>
      {voiceOpen && (
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 24 }}
          transition={{ duration: 0.22, ease: "easeOut" }}
          className="absolute inset-0 z-50 flex flex-col bg-[#121212]"
        >
          {/* Top Bar */}
          <header className="flex shrink-0 items-center justify-between border-b border-[#2C2C2E] bg-[#121212] px-4 py-3.5">
            <button
              type="button"
              onClick={() => setVoiceOpen(false)}
              aria-label="Close Voice Assistant"
              className="flex h-9 w-9 items-center justify-center rounded-lg text-white hover:bg-[#1C1C1E]"
            >
              <X className="h-5 w-5" />
            </button>

            <h1 className="text-base font-semibold text-white">
              Voice Assistant
            </h1>

            {/* Interactive EN / TE / HI switcher pill */}
            <div
              role="group"
              aria-label="Voice language"
              className="flex items-center rounded-full border border-[#2C2C2E] bg-[#1C1C1E] px-2 py-1 text-[11px] font-semibold"
            >
              {LANGUAGES.map((lang, idx) => {
                const active = voiceLanguage === lang;
                return (
                  <React.Fragment key={lang}>
                    {idx > 0 && (
                      <span className="mx-1 text-[#52525B]">/</span>
                    )}
                    <button
                      type="button"
                      onClick={() => setVoiceLanguage(lang)}
                      className={`rounded px-1 transition-colors ${
                        active
                          ? "font-bold text-[#10B981]"
                          : "text-[#A1A1AA] hover:text-white"
                      }`}
                    >
                      {lang}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
          </header>

          {/* Compact Listening Waveform Header */}
          <div className="flex shrink-0 flex-col items-center justify-center py-4">
            <button
              type="button"
              onClick={toggleMicListening}
              aria-label="Toggle listening state"
              className="flex h-9 items-center justify-center gap-1.5"
            >
              {WAVEFORM_BARS.map((bar, i) => (
                <motion.span
                  key={i}
                  className="w-1 rounded-full bg-[#10B981]"
                  animate={
                    isListening
                      ? { height: [bar.min, bar.max, bar.min] }
                      : { height: 8 }
                  }
                  transition={
                    isListening
                      ? {
                          duration: 0.85,
                          repeat: Infinity,
                          delay: bar.delay,
                          ease: "easeInOut",
                        }
                      : { duration: 0.2 }
                  }
                />
              ))}
            </button>
            <span className="mt-1.5 text-[11px] font-semibold tracking-widest text-[#10B981] uppercase">
              {isListening ? "LISTENING..." : "PAUSED • TAP MIC"}
            </span>
          </div>

          {/* Chat Bubbles + Embedded Live Telemetry Card */}
          <div className="flex-1 space-y-3.5 overflow-y-auto px-4 pb-4">
            {messages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[82%] rounded-xl rounded-br-sm border border-[#3A3A3C] bg-[#2C2C2E] px-3.5 py-2.5 text-sm leading-relaxed text-white">
                      {msg.text}
                    </div>
                  </div>
                );
              }

              const liveMatched = msg.matchedBus;
              const liveRouteLabel =
                liveMatched?.routeNumber === "5A"
                  ? "Route 5A • Karimnagar Exp"
                  : `Route ${liveMatched?.routeNumber ?? "218"} • ${
                      liveMatched?.destination ?? "Hyderabad"
                    }`;

              return (
                <div key={msg.id} className="flex flex-col items-start gap-2.5">
                  <div className="max-w-[88%] rounded-xl rounded-bl-sm border border-[#2C2C2E] bg-[#1C1C1E] px-3.5 py-2.5 text-sm leading-relaxed text-white">
                    {msg.text}
                  </div>

                  {liveMatched && (
                    <div className="w-full overflow-hidden rounded-xl border border-[#2C2C2E] bg-[#1C1C1E]">
                      {/* Dark Google Map Mini-Preview */}
                      <div className="relative h-32 w-full border-b border-[#2C2C2E] bg-[#121212]">
                        <SmartBusMap
                          buses={[liveMatched]}
                          focusBus={liveMatched}
                          selectedBusId={liveMatched.id}
                          showPolyline={true}
                          showTraffic={false}
                          center={{ lat: liveMatched.lat, lng: liveMatched.lng }}
                          zoom={13.1}
                          interactive={true}
                          compactMarkers={true}
                          forceEmeraldFocusMarker={true}
                          showMissingKeyBanner={false}
                          mapInstanceId={`voice-preview-${msg.id}`}
                        />
                        <div className="pointer-events-none absolute left-2.5 top-2.5 z-10 flex items-center gap-1.5 rounded-md border border-[#2C2C2E] bg-[#121212]/90 px-2 py-1 text-[11px] font-medium text-[#10B981]">
                          <Navigation className="h-3 w-3" />
                          <span>Live Telemetry</span>
                        </div>
                      </div>

                      {/* Card Footer */}
                      <div className="flex items-center justify-between gap-3 p-3.5">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-white">
                            {liveRouteLabel}
                          </p>
                          <p className="mt-1 flex items-center gap-1.5 text-xs font-medium text-[#10B981]">
                            <Clock className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              {liveMatched.etaMinutes} min arrival (
                              {liveMatched.distanceKm} km)
                            </span>
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() => handleTrackLive(liveMatched.id)}
                          className="flex shrink-0 items-center gap-1.5 rounded-lg bg-[#10B981] px-3.5 py-2 text-xs font-bold text-[#09090B] transition-opacity hover:opacity-95 active:scale-95"
                        >
                          <span>Track Live</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={chatEndRef} />
          </div>

          {/* Keyboard Input Fallback Bar */}
          <AnimatePresence>
            {showKeyboard && (
              <motion.form
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSubmitQuery(textInput);
                }}
                className="border-t border-[#2C2C2E] bg-[#1C1C1E] px-4 py-2.5"
              >
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={textInput}
                    onChange={(e) => setTextInput(e.target.value)}
                    placeholder={
                      voiceLanguage === "TE"
                        ? "బస్సు రూట్ లేదా గమ్యాన్ని టైప్ చేయండి..."
                        : voiceLanguage === "HI"
                          ? "बस नंबर या गंतव्य लिखें..."
                          : "Ask about bus 218, 5A, Gachibowli, KPHB..."
                    }
                    className="flex-1 rounded-xl border border-[#2C2C2E] bg-[#121212] px-3.5 py-2 text-sm text-white placeholder:text-[#A1A1AA] focus:border-[#10B981] focus:outline-none"
                    autoFocus
                  />
                  <button
                    type="submit"
                    aria-label="Send query"
                    className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#10B981] text-[#09090B] active:scale-95"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                </div>
              </motion.form>
            )}
          </AnimatePresence>

          {/* Bottom Dock with generous pb-6 so "Tap to speak" is never clipped */}
          <footer className="shrink-0 border-t border-[#2C2C2E] bg-[#121212] px-5 pt-4 pb-6">
            <div className="relative flex items-center justify-center">
              <button
                type="button"
                onClick={() => setShowKeyboard((prev) => !prev)}
                aria-label="Toggle keyboard input"
                className={`absolute left-2 flex h-11 w-11 items-center justify-center rounded-xl border transition-colors ${
                  showKeyboard
                    ? "border-[#10B981] bg-[#1C1C1E] text-[#10B981]"
                    : "border-[#2C2C2E] bg-[#1C1C1E] text-[#A1A1AA] hover:text-white"
                }`}
              >
                <Keyboard className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={toggleMicListening}
                aria-label="Tap to speak"
                className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#10B981] text-[#09090B] transition-transform hover:scale-105 active:scale-95"
              >
                <Mic className="h-6 w-6" strokeWidth={2.2} />
              </button>
            </div>
            <p className="mt-2.5 text-center text-xs font-medium text-[#A1A1AA]">
              Tap to speak
            </p>
          </footer>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
