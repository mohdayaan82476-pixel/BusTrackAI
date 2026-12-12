"use client";

import React from "react";

interface SmartBusLogoProps {
  size?: "sm" | "md";
}

/**
 * Clean geometric TGSRTC-inspired bus emblem (zero gradients or neon effects).
 */
export function SmartBusLogo({ size = "md" }: SmartBusLogoProps) {
  const boxSize = size === "sm" ? "h-8 w-8 rounded-lg" : "h-9 w-9 rounded-xl";
  const iconSize = size === "sm" ? 18 : 20;

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center bg-brand text-white shadow-card ${boxSize}`}
    >
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <rect
          x="4.5"
          y="3.5"
          width="15"
          height="14.5"
          rx="3.2"
          stroke="currentColor"
          strokeWidth="2"
        />
        <path d="M4.5 11.5H19.5" stroke="currentColor" strokeWidth="1.8" />
        <path d="M8.5 3.5V11.5" stroke="currentColor" strokeWidth="1.4" />
        <circle cx="8" cy="14.75" r="1.15" fill="currentColor" />
        <circle cx="16" cy="14.75" r="1.15" fill="currentColor" />
        <path
          d="M7 18V20M17 18V20"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
