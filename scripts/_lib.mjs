// Shared helpers for the QA scripts. These files live inside the bot folder on
// purpose: `import "playwright"` resolves from the script's own location
// (the bot's node_modules), so the scripts work no matter which project the
// Claude session's cwd points at. Inline `node -e "import('playwright')"`
// resolves from the cwd instead and fails in other projects.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const QA_DIR = join(ROOT, "data", "qa");
export const SCREENSHOTS_DIR = join(ROOT, "data", "screenshots");
mkdirSync(QA_DIR, { recursive: true });
mkdirSync(SCREENSHOTS_DIR, { recursive: true });

// Tiny argv parser: positional args + `--flag value` / `--flag` booleans.
export function parseArgs(argv, booleans = []) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (booleans.includes(key)) flags[key] = true;
      else flags[key] = argv[++i];
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

export function fail(message) {
  console.error(message);
  process.exit(1);
}

export function requireUrl(raw, usage) {
  if (!raw) fail(usage);
  try {
    const u = new URL(raw);
    if (!["http:", "https:", "file:"].includes(u.protocol)) throw new Error("protocol");
    return u.href;
  } catch {
    fail(`Invalid URL: ${raw}\n${usage}`);
  }
}

// Auth state names become file names: keep them to a safe charset.
export function authPath(name) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name ?? "")) fail(`Invalid auth name: ${name} (use A-Z, 0-9, _ or -)`);
  return join(QA_DIR, `auth-${name}.json`);
}

// "load" first, then a best-effort network idle: pages with long polling or
// analytics beacons never reach networkidle and would time out the whole run.
export async function gotoSettled(page, url) {
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
}
