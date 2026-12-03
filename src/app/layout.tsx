import type { Metadata } from "next";
import { Cormorant_Garamond, Inter, Plus_Jakarta_Sans } from "next/font/google";

import { TooltipProvider } from "@/components/ui/tooltip";
import { readSiteTheme } from "@/lib/site-theme";

import "./globals.css";

const plusJakartaSans = Plus_Jakarta_Sans({
  display: "swap",
  subsets: ["latin"],
  variable: "--font-ui",
  weight: ["400", "500", "600", "700", "800"],
});

// Only used by the "tma" site theme, so they are not preloaded for everyone else.
const tmaUi = Inter({
  display: "swap",
  preload: false,
  subsets: ["latin"],
  variable: "--font-tma-ui",
});

const tmaDisplay = Cormorant_Garamond({
  display: "swap",
  preload: false,
  subsets: ["latin"],
  variable: "--font-tma-display",
  weight: ["500", "600"],
});

export const metadata: Metadata = {
  title: "SignuDoc",
  description:
    "Free e-signature software for small businesses. Upload, send, sign — no enterprise circus required.",
  icons: {
    icon: "/icon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const theme = readSiteTheme();
  const themeFonts =
    theme === "tma" ? ` ${tmaUi.variable} ${tmaDisplay.variable}` : "";

  return (
    <html lang="en" data-theme={theme ?? undefined}>
      <body className={`${plusJakartaSans.variable}${themeFonts} antialiased`}>
        <TooltipProvider>{children}</TooltipProvider>
      </body>
    </html>
  );
}
