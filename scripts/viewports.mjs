// Responsive screenshots at 320 / 390 / 768 / 1440 / 2560 px.
// Usage: node viewports.mjs <url> [--auth <name>] [--headless]
// Prints one JSON line: { url, shots: [{ name, width, height, path }] }.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { SCREENSHOTS_DIR, parseArgs, requireUrl, authPath, gotoSettled, fail } from "./_lib.mjs";

const USAGE = "Usage: node viewports.mjs <url> [--auth <name>] [--headless]";
const { pos, flags } = parseArgs(process.argv.slice(2), ["headless"]);
const url = requireUrl(pos[0], USAGE);

let storageState;
if (flags.auth) {
  storageState = authPath(flags.auth);
  if (!existsSync(storageState)) fail(`Auth state not found: ${storageState} (run save-auth.mjs first)`);
}

const VIEWPORTS = [
  ["mobile-narrow", { width: 320, height: 640 }],
  ["mobile", { width: 390, height: 844 }],
  ["tablet", { width: 768, height: 1024 }],
  ["desktop", { width: 1440, height: 900 }],
  ["wide", { width: 2560, height: 1440 }],
];

const ts = Date.now();
const shots = [];
const browser = await chromium.launch({ headless: !!flags.headless });
try {
  for (const [name, viewport] of VIEWPORTS) {
    // DPR 2 only where it matters (phones/tablets); 2560 px at DPR 2 makes
    // huge files that Telegram refuses as photos.
    const ctx = await browser.newContext({
      viewport,
      deviceScaleFactor: viewport.width <= 1024 ? 2 : 1,
      ...(storageState ? { storageState } : {}),
    });
    const page = await ctx.newPage();
    await gotoSettled(page, url);
    const path = join(SCREENSHOTS_DIR, `vp-${name}-${ts}.png`);
    await page.screenshot({ path, fullPage: true });
    shots.push({ name, ...viewport, path });
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify({ url, shots }));
