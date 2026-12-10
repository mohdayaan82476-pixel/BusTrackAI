import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: "#121212",
        surface: "#1C1C1E",
        border: "#2C2C2E",
        emerald: {
          DEFAULT: "#10B981",
          500: "#10B981",
          600: "#059669",
        },
        amber: {
          DEFAULT: "#F59E0B",
          500: "#F59E0B",
        },
        coral: {
          DEFAULT: "#EF4444",
          500: "#EF4444",
        },
      },
      fontFamily: {
        sans: ["var(--font-inter)", "Inter", "system-ui", "sans-serif"],
      },
    },
  },
  plugins: [],
};

export default config;
