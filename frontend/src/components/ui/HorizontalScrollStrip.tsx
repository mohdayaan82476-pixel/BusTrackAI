"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

interface HorizontalScrollStripProps {
  children: React.ReactNode;
  className?: string;
  scrollStep?: number;
  showArrows?: boolean;
  ariaLabel?: string;
}

export function HorizontalScrollStrip({
  children,
  className = "",
  scrollStep = 260,
  showArrows = true,
  ariaLabel = "Scrollable horizontal strip",
}: HorizontalScrollStripProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const dragStateRef = useRef({
    active: false,
    startX: 0,
    startScrollLeft: 0,
    didDrag: false,
  });

  const updateScrollArrows = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(maxScroll - el.scrollLeft > 4);
  }, []);

  // Keep arrow visibility synced with scroll position and content width
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    let rafId = 0;
    const scheduleUpdate = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        updateScrollArrows();
      });
    };

    scheduleUpdate();

    const onScroll = () => updateScrollArrows();
    el.addEventListener("scroll", onScroll, { passive: true });

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleUpdate)
        : null;
    observer?.observe(el);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [updateScrollArrows, children]);

  // Translate vertical mouse wheel into smooth horizontal scrolling
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        e.stopPropagation();
        el.scrollLeft += e.deltaY;
      }
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  const endDrag = useCallback(() => {
    if (!dragStateRef.current.active) return;
    dragStateRef.current.active = false;
    setIsDragging(false);
    // Reset didDrag after the click event cycle completes
    setTimeout(() => {
      dragStateRef.current.didDrag = false;
    }, 0);
  }, []);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !scrollRef.current) return;
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      startScrollLeft: scrollRef.current.scrollLeft,
      didDrag: false,
    };
    setIsDragging(true);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!dragStateRef.current.active || !scrollRef.current) return;
    const dx = e.clientX - dragStateRef.current.startX;
    if (Math.abs(dx) > 6) {
      dragStateRef.current.didDrag = true;
    }
    scrollRef.current.scrollLeft = dragStateRef.current.startScrollLeft - dx;
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragStateRef.current.didDrag) {
      e.preventDefault();
      e.stopPropagation();
      dragStateRef.current.didDrag = false;
    }
  };

  const scrollByStep = (delta: number) => {
    scrollRef.current?.scrollBy({ left: delta, behavior: "smooth" });
  };

  return (
    <div
      className="group relative w-full"
      onPointerDown={(e) => {
        // Prevent parent Framer Motion vertical drag sheet from intercepting mouse horizontal drag
        if (e.pointerType === "mouse") {
          e.stopPropagation();
        }
      }}
    >
      {showArrows && canScrollLeft && (
        <button
          type="button"
          onClick={() => scrollByStep(-scrollStep)}
          aria-label="Scroll left"
          className="group/btn absolute -left-2 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-ink active:scale-95"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-full border border-line bg-surface shadow-float transition-colors group-hover/btn:bg-subtle">
            <ChevronLeft className="h-4 w-4" />
          </span>
        </button>
      )}

      <div
        ref={scrollRef}
        aria-label={ariaLabel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={endDrag}
        onMouseLeave={endDrag}
        onClickCapture={handleClickCapture}
        onDragStart={(e) => e.preventDefault()}
        className={`flex overflow-x-auto no-scrollbar select-none ${
          isDragging ? "cursor-grabbing" : "cursor-grab"
        } ${className}`}
      >
        {children}
      </div>

      {showArrows && canScrollRight && (
        <button
          type="button"
          onClick={() => scrollByStep(scrollStep)}
          aria-label="Scroll right"
          className="group/btn absolute -right-2 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-ink active:scale-95"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-full border border-line bg-surface shadow-float transition-colors group-hover/btn:bg-subtle">
            <ChevronRight className="h-4 w-4" />
          </span>
        </button>
      )}
    </div>
  );
}
