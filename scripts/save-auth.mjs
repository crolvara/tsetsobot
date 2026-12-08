// Save a logged-in browser state (cookies + localStorage) for reuse with
// `--auth <name>` in qa-pass.mjs / viewports.mjs.
// Usage: node save-auth.mjs <login-url> <name> [--until <url-substring>] [--timeout-sec 300]
//
// There is no stdin when Claude runs this through Bash, so it never waits for
// Enter. It opens a visible browser and finishes when:
//   - the URL contains --until (if given), or
//   - the page has left the login URL (no --until) and stayed away for 3 s, or
//   - the user closes the window, or the timeout expires.
// The state is re-saved every 2 s while the window is open, so closing the
// window manually still keeps the latest login.
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { parseArgs, requireUrl, authPath, fail } from "./_lib.mjs";

const USAGE = "Usage: node save-auth.mjs <login-url> <name> [--until <url-substring>] [--timeout-sec 300]";
const { pos, flags } = parseArgs(process.argv.slice(2));
const loginUrl = requireUrl(pos[0], USAGE);
const file = authPath(pos[1]);
const timeoutSec = Number(flags["timeout-sec"] ?? 300);
if (!Number.isFinite(timeoutSec) || timeoutSec < 10 || timeoutSec > 3600) fail("--timeout-sec must be 10..3600");

const loginPath = new URL(loginUrl);
const isOnLogin = (u) => {
  try {
    const x = new URL(u);
    return x.origin === loginPath.origin && x.pathname === loginPath.pathname;
  } catch {
    return true;
  }
};

const browser = await chromium.launch({ headless: false });
const ctx = await browser.newContext();
const page = await ctx.newPage();
let closed = false;
page.on("close", () => { closed = true; });
await page.goto(loginUrl);

let saved = false;
let reason = "timeout";
let awaySince = null;
const deadline = Date.now() + timeoutSec * 1000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  if (closed) { reason = "window-closed"; break; }
  try {
    await writeFile(file, JSON.stringify(await ctx.storageState(), null, 2));
    saved = true;
  } catch {
    // context going away; last good save stays on disk
  }
  const current = page.url();
  if (flags.until) {
    if (current.includes(flags.until)) { reason = "until-matched"; break; }
  } else if (!isOnLogin(current)) {
    awaySince ??= Date.now();
    if (Date.now() - awaySince >= 3000) { reason = "left-login-page"; break; }
  } else {
    awaySince = null;
  }
}
if (!closed) {
  // Final save so cookies set by the very last redirect are included.
  try {
    await writeFile(file, JSON.stringify(await ctx.storageState(), null, 2));
    saved = true;
  } catch {}
}
await browser.close().catch(() => {});
console.log(JSON.stringify({ saved, file, reason }));
process.exit(saved ? 0 : 1);
