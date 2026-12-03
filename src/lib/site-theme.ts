import { type EnvSource, readEnv } from "./utils/env.ts";

/** The site themes an install can choose with SITE_THEME. */
export const SITE_THEMES = ["tma"] as const;

export type SiteTheme = (typeof SITE_THEMES)[number];

/**
 * The install's site theme from SITE_THEME, or null for the default look.
 * An unknown value is ignored, so a typo never breaks the site.
 */
export function readSiteTheme(env: EnvSource = process.env): SiteTheme | null {
  const value = readEnv(env, "SITE_THEME")?.toLowerCase();

  return SITE_THEMES.find((theme) => theme === value) ?? null;
}
