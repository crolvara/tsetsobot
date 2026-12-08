// Full QA pass on one URL: console + page errors + failed/4xx/5xx requests,
// viewport + full-page screenshots, axe-core WCAG audit and a HAR capture.
// Usage: node qa-pass.mjs <url> [--auth <name>] [--network slow3g|offline] [--headless]
// Prints one JSON line with absolute artifact paths and counts.
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { AxeBuilder } from "@axe-core/playwright";
import { QA_DIR, SCREENSHOTS_DIR, parseArgs, requireUrl, authPath, gotoSettled, fail } from "./_lib.mjs";

const USAGE = "Usage: node qa-pass.mjs <url> [--auth <name>] [--network slow3g|offline] [--headless]";
const { pos, flags } = parseArgs(process.argv.slice(2), ["headless"]);
const url = requireUrl(pos[0], USAGE);
if (flags.network && !["slow3g", "offline"].includes(flags.network)) fail(USAGE);

let storageState;
if (flags.auth) {
  storageState = authPath(flags.auth);
  if (!existsSync(storageState)) fail(`Auth state not found: ${storageState} (run save-auth.mjs first)`);
}

const ts = Date.now();
const out = {
  shot: join(SCREENSHOTS_DIR, `qa-${ts}.png`),
  fullShot: join(SCREENSHOTS_DIR, `qa-${ts}-full.png`),
  axe: join(QA_DIR, `axe-${ts}.json`),
  console: join(QA_DIR, `console-${ts}.json`),
  har: join(QA_DIR, `har-${ts}.har`),
};

const browser = await chromium.launch({ headless: !!flags.headless });
try {
  const ctx = await browser.newContext({
    recordHar: { path: out.har },
    ...(storageState ? { storageState } : {}),
  });
  const page = await ctx.newPage();
  const consoleLog = [];
  const network = [];
  page.on("console", (m) => consoleLog.push({ type: m.type(), text: m.text(), loc: m.location() }));
  page.on("pageerror", (e) => consoleLog.push({ type: "pageerror", text: e.message, stack: e.stack }));
  page.on("requestfailed", (r) => network.push({ url: r.url(), method: r.method(), failure: r.failure()?.errorText }));
  page.on("response", (r) => {
    if (r.status() >= 400) network.push({ url: r.url(), status: r.status(), method: r.request().method() });
  });

  if (flags.network) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", flags.network === "offline"
      ? { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
      : { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 });
  }

  let navError = null;
  try {
    await gotoSettled(page, url);
  } catch (err) {
    // Offline mode or a dead URL is a finding, not a script failure: keep
    // collecting whatever evidence exists.
    navError = String(err?.message ?? err);
  }

  await page.screenshot({ path: out.shot });
  await page.screenshot({ path: out.fullShot, fullPage: true });
  let violations = [];
  if (!navError) {
    violations = (await new AxeBuilder({ page }).analyze()).violations;
  }
  await writeFile(out.axe, JSON.stringify(violations, null, 2));
  await writeFile(out.console, JSON.stringify({ url, navError, console: consoleLog, network }, null, 2));
  await ctx.close(); // flushes the HAR

  console.log(JSON.stringify({
    url,
    ...out,
    navError,
    axeViolations: violations.length,
    consoleErrors: consoleLog.filter((l) => l.type === "error" || l.type === "pageerror").length,
    netFails: network.length,
    ts,
  }));
} finally {
  await browser.close();
}
