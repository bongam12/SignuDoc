import assert from "node:assert/strict";
import test from "node:test";

import { readSiteTheme } from "./site-theme.ts";

test("no SITE_THEME means the default look", () => {
  assert.equal(readSiteTheme({}), null);
  assert.equal(readSiteTheme({ SITE_THEME: "" }), null);
});

test("SITE_THEME=tma picks the TMA theme, whatever the case", () => {
  assert.equal(readSiteTheme({ SITE_THEME: "tma" }), "tma");
  assert.equal(readSiteTheme({ SITE_THEME: " TMA " }), "tma");
});

test("an unknown SITE_THEME is ignored", () => {
  assert.equal(readSiteTheme({ SITE_THEME: "purple" }), null);
});
