import { Bot, InputFile } from "grammy";
import { query, AbortError } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, statSync, mkdirSync, createReadStream } from "node:fs";
import { readFile, writeFile, rename, appendFile, unlink, stat } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================================
// RATE LIMITING
// ============================================================================
const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute window
const RATE_LIMIT_MAX_REQUESTS = 20;  // max requests per window per user
const rateLimitMap = new Map(); // userId -> { count, windowStart }

function isRateLimited(userId) {
  const now = Date.now();
  const id = String(userId);
  let entry = rateLimitMap.get(id);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    entry = { count: 1, windowStart: now };
    rateLimitMap.set(id, entry);
    return false;
  }

  entry.count++;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }
  return false;
}

// Cleanup old rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(id);
    }
  }
}, 5 * 60_000).unref();

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ALLOWED = new Set(
  (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number),
);
const DEFAULT_CWD = process.env.CLAUDE_WORKING_DIR ?? process.cwd();
const PERMISSION_MODE = process.env.CLAUDE_PERMISSION_MODE ?? "bypassPermissions";
// Memory injection adds ~2500 tokens/turn on new sessions and slows responses.
// Off by default; set BOT_MEMORY=1 to re-enable.
const MEMORY_ENABLED = process.env.BOT_MEMORY === "1";

const DATA_DIR = join(__dirname, "data");
const STATE_FILE = join(DATA_DIR, "state.json");
const LOG_FILE = join(DATA_DIR, "transcript.jsonl");
const MEMORY_FILE = join(DATA_DIR, "memory.jsonl");
const PINNED_FILE = join(DATA_DIR, "memory-pinned.md");
const SCREENSHOTS_DIR = join(DATA_DIR, "screenshots");
const QA_DIR = join(DATA_DIR, "qa"); // axe reports, HAR captures, Lighthouse JSON, console+network logs

// Token budget for memory injection. ~4 chars per token.
const MEM_TOTAL_CHAR_CAP = 10000; // ~2500 tokens
const MEM_PINNED_CHAR_CAP = 2000;
const MEM_RECENT_CHAR_CAP = 6000;
const MEM_OLDER_CHAR_CAP = 2000;
const MEM_ENTRY_A_CAP = 800; // truncate per-entry assistant text

if (!TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is missing");
if (ALLOWED.size === 0) throw new Error("TELEGRAM_ALLOWED_USER_IDS is empty");

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(SCREENSHOTS_DIR, { recursive: true });
mkdirSync(QA_DIR, { recursive: true });

// chatId -> { currentSessionId, cwd, sessionHistory: [] }
let chats = {};

async function loadState() {
  try {
    const raw = await readFile(STATE_FILE, "utf8");
    chats = JSON.parse(raw)?.chats ?? {};
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.error("loadState failed, resetting to empty:", err);
    }
    chats = {};
  }
}

// Serialize all saveState() calls so concurrent writes can't clobber each
// other on the shared tmp filename or interleave renames.
let saveStateChain = Promise.resolve();
let saveTmpCounter = 0;
async function saveState() {
  saveStateChain = saveStateChain.catch(() => {}).then(async () => {
    const tmp = `${STATE_FILE}.${process.pid}.${++saveTmpCounter}.tmp`;
    await writeFile(tmp, JSON.stringify({ chats }, null, 2), "utf8");
    await rename(tmp, STATE_FILE);
  });
  return saveStateChain;
}

// Fire-and-forget logging: callers don't need to await — internal chain
// preserves write order. Keeps Claude's message loop from blocking on disk I/O
// after every assistant/tool_result/result event.
let logChain = Promise.resolve();
function logEvent(event) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n";
  logChain = logChain.catch(() => {}).then(() =>
    appendFile(LOG_FILE, line, "utf8").catch((err) => {
      console.error("logEvent failed:", err);
    })
  );
  return logChain;
}

// Memory cache. memory.jsonl is append-only and grows linearly; reading the
// whole file on every new session/turn becomes a real cost over time. We cache
// parsed entries and re-load only when stat (size+mtime) changes.
let memoryCache = null;
let memoryCacheKey = null;

// Memory: append a Q/A entry after each successful turn.
async function appendMemoryEntry({ chat, sessionId, cwd, q, a }) {
  const aTruncated = a && a.length > MEM_ENTRY_A_CAP
    ? a.slice(0, MEM_ENTRY_A_CAP) + "…"
    : a ?? "";
  const entry = { ts: new Date().toISOString(), chat, sessionId, cwd, q, a: aTruncated };
  try {
    await appendFile(MEMORY_FILE, JSON.stringify(entry) + "\n", "utf8");
    if (memoryCache !== null) {
      memoryCache.push(entry);
      // Refresh the cache key so the next loadMemoryEntries() returns the
      // updated cache without re-reading the file from disk.
      try {
        const s = await stat(MEMORY_FILE);
        memoryCacheKey = `${s.size}-${s.mtimeMs}`;
      } catch {
        memoryCacheKey = null;
      }
    }
  } catch (err) {
    console.error("appendMemoryEntry failed:", err);
  }
}

async function loadMemoryEntries() {
  let key;
  try {
    const s = await stat(MEMORY_FILE);
    key = `${s.size}-${s.mtimeMs}`;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    if (memoryCache !== null && memoryCacheKey === "missing") return memoryCache;
    memoryCache = [];
    memoryCacheKey = "missing";
    return memoryCache;
  }
  if (memoryCache !== null && memoryCacheKey === key) return memoryCache;
  const raw = await readFile(MEMORY_FILE, "utf8");
  memoryCache = raw.split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
  memoryCacheKey = key;
  return memoryCache;
}

async function loadPinnedRaw() {
  try {
    return await readFile(PINNED_FILE, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return "";
  }
}

// Line-aware tail truncation: keep complete trailing lines that fit under cap,
// rather than slice(-N) which can start mid-line and yield a malformed bullet.
function trimPinnedTail(raw) {
  if (raw.length <= MEM_PINNED_CHAR_CAP) return raw.trim();
  const lines = raw.split("\n");
  const kept = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const len = lines[i].length + 1;
    if (total + len > MEM_PINNED_CHAR_CAP) break;
    kept.push(lines[i]);
    total += len;
  }
  return kept.reverse().join("\n").trim();
}

async function appendPinned(text) {
  const ts = new Date().toISOString();
  const line = `- (${ts}) ${text.replace(/\n/g, " ")}\n`;
  try {
    await appendFile(PINNED_FILE, line, "utf8");
  } catch (err) {
    console.error("appendPinned failed:", err);
    throw err;
  }
}

function fmtEntryDetailed(e) {
  const ts = e.ts?.replace("T", " ").slice(0, 16) ?? "";
  const cwdShort = e.cwd ? e.cwd.split(/[\\/]/).slice(-1)[0] : "?";
  const qShort = (e.q ?? "").slice(0, 200);
  const aShort = (e.a ?? "").slice(0, 400);
  return `### ${ts} — session ${e.sessionId ?? "?"} (${cwdShort})\n**Q:** ${qShort}\n**A:** ${aShort}\n`;
}

function fmtEntryCompact(e) {
  const ts = e.ts?.replace("T", " ").slice(0, 16) ?? "";
  const cwdShort = e.cwd ? e.cwd.split(/[\\/]/).slice(-1)[0] : "?";
  const qShort = (e.q ?? "").slice(0, 80).replace(/\n/g, " ");
  return `- ${ts} (${cwdShort}): ${qShort}`;
}

// Build the memory block injected into Claude's system prompt for new sessions.
async function buildMemoryPrompt(chatId) {
  const allEntries = (await loadMemoryEntries())
    .filter((e) => !chatId || e.chat === chatId)
    .reverse(); // newest first

  const pinned = trimPinnedTail(await loadPinnedRaw());

  // Detailed: take entries newest-first until we hit the recent cap.
  const detailedParts = [];
  let detailedSize = 0;
  let detailedTaken = 0;
  for (const e of allEntries) {
    const formatted = fmtEntryDetailed(e);
    if (detailedSize + formatted.length > MEM_RECENT_CHAR_CAP) break;
    detailedParts.push(formatted);
    detailedSize += formatted.length;
    detailedTaken++;
  }

  // Older: rest as compact one-liners, oldest-first within their slice, cap to OLDER cap.
  const olderEntries = allEntries.slice(detailedTaken);
  const olderParts = [];
  let olderSize = 0;
  for (const e of olderEntries) {
    const formatted = fmtEntryCompact(e) + "\n";
    if (olderSize + formatted.length > MEM_OLDER_CHAR_CAP) break;
    olderParts.push(formatted);
    olderSize += formatted.length;
  }
  const olderDropped = olderEntries.length - olderParts.length;

  if (!pinned && detailedParts.length === 0 && olderParts.length === 0) {
    return "";
  }

  const sections = [
    "# Минала памет от Telegram bot (за контекст)",
    "Това е дестилат на минали разговори с този потребител през Telegram. Пълната история е в data/transcript.jsonl на бота.",
  ];
  if (pinned) {
    sections.push(`## Закачени факти (от /remember)\n${pinned}`);
  }
  if (detailedParts.length) {
    sections.push(`## Скорошни разговори (новите първи)\n${detailedParts.join("\n")}`);
  }
  if (olderParts.length || olderDropped) {
    let body = `## По-стари разговори (резюме)\n${olderParts.join("")}`;
    if (olderDropped) body += `\n_…и още ${olderDropped} по-стари записа в transcript.jsonl_`;
    sections.push(body);
  }

  const out = sections.join("\n\n");
  return out.length > MEM_TOTAL_CHAR_CAP ? out.slice(0, MEM_TOTAL_CHAR_CAP) + "\n…(орязано)" : out;
}

function chatState(chatId) {
  const id = String(chatId);
  if (!chats[id]) {
    chats[id] = { currentSessionId: null, cwd: DEFAULT_CWD, sessionHistory: [] };
  }
  return chats[id];
}

function authorized(ctx) {
  return ctx.from && ALLOWED.has(ctx.from.id);
}

async function sendLong(ctx, text) {
  if (!text) return;
  const LIMIT = 3800;
  let rest = text;
  while (rest.length > LIMIT) {
    let cut = rest.lastIndexOf("\n", LIMIT);
    if (cut < LIMIT / 2) cut = LIMIT;
    // Avoid splitting a UTF-16 surrogate pair (emoji etc.) at the cut.
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF) cut--;
    await ctx.reply(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.length) await ctx.reply(rest);
}

// Per-chat run management. Each chat has a single chained promise so state
// writes (s.currentSessionId / sessionHistory) cannot interleave. When a new
// prompt arrives while another is in flight (or queued), we abort the previous
// one — the user's new message takes priority instead of waiting in line.
const chatRuns = new Map(); // chatId -> { chain: Promise, latestAbort: AbortController | null, lastActivity: number }
const CHAT_RUNS_MAX_AGE_MS = 30 * 60_000; // 30 minutes of inactivity before cleanup

// Aborts the current in-flight or queued run for a chat (if any).
// Returns true if it actually triggered an abort, false if nothing was active.
function abortActiveRun(chatId) {
  const id = String(chatId);
  const entry = chatRuns.get(id);
  if (entry?.latestAbort && !entry.latestAbort.signal.aborted) {
    entry.latestAbort.abort();
    return true;
  }
  return false;
}

function runPrompt(ctx, prompt, opts = {}) {
  const id = String(ctx.chat.id);
  let entry = chatRuns.get(id);
  if (!entry) {
    entry = { chain: Promise.resolve(), latestAbort: null, lastActivity: Date.now() };
    chatRuns.set(id, entry);
  }
  entry.lastActivity = Date.now();

  // Abort any in-flight or queued run for this chat.
  if (abortActiveRun(ctx.chat.id)) {
    ctx.reply("⏹ Спрях предишната команда.").catch(() => {});
  }

  const abortController = new AbortController();
  entry.latestAbort = abortController;

  // Use a unique run ID to prevent race conditions
  const runId = Symbol("run");
  entry.currentRunId = runId;

  entry.chain = entry.chain
    .catch(() => {})
    .then(async () => {
      // Check both abort signal AND if a newer run has taken over
      if (abortController.signal.aborted || entry.currentRunId !== runId) return;
      try {
        await processPrompt(ctx, prompt, { ...opts, abortController });
      } catch (err) {
        // processPrompt handles its own errors; this is purely defensive.
        console.error("processPrompt threw:", err);
      } finally {
        // Clear latestAbort if it still points to our (now-finished) controller,
        // so the next prompt doesn't spuriously "abort" an already-completed run.
        // If a newer prompt has overwritten it, leave it alone.
        if (entry.latestAbort === abortController) {
          entry.latestAbort = null;
        }
        if (entry.currentRunId === runId) {
          entry.currentRunId = null;
        }
      }
    });

  return entry.chain;
}

// Cleanup stale chatRuns entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of chatRuns) {
    if (!entry.latestAbort && now - entry.lastActivity > CHAT_RUNS_MAX_AGE_MS) {
      chatRuns.delete(id);
    }
  }
}, 10 * 60_000).unref();

// Tracked message IDs per chat for /new cleanup. In-memory only — restart
// drops the list (those messages stay in Telegram, untouched). Telegram allows
// bots to delete messages only within ~48h, so older entries fail silently.
const trackedMessages = new Map(); // chatId -> { msgs: number[], lastActivity: number }
const MAX_TRACKED = 1000;
const TRACKED_MAX_AGE_MS = 48 * 60 * 60_000; // 48 hours (Telegram's delete window)

function trackMessage(chatId, msgId) {
  if (chatId === undefined || chatId === null || !msgId) return;
  const id = String(chatId);
  let entry = trackedMessages.get(id);
  if (!entry) {
    entry = { msgs: [], lastActivity: Date.now() };
    trackedMessages.set(id, entry);
  }
  entry.lastActivity = Date.now();
  entry.msgs.push(msgId);
  if (entry.msgs.length > MAX_TRACKED) {
    entry.msgs.splice(0, entry.msgs.length - MAX_TRACKED);
  }
}

// Cleanup old tracked messages entries every hour
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of trackedMessages) {
    if (now - entry.lastActivity > TRACKED_MAX_AGE_MS) {
      trackedMessages.delete(id);
    }
  }
}, 60 * 60_000).unref();

async function purgeTrackedMessages(chatId) {
  const id = String(chatId);
  const entry = trackedMessages.get(id);
  if (!entry || entry.msgs.length === 0) return 0;
  // Snapshot then reset immediately so concurrent replies start a fresh list.
  const list = entry.msgs;
  trackedMessages.set(id, { msgs: [], lastActivity: Date.now() });
  let deleted = 0;
  for (const msgId of list) {
    try {
      await bot.api.deleteMessage(chatId, msgId);
      deleted++;
    } catch {
      // 48h window expired, message already gone, or non-deletable kind — ignore.
    }
  }
  return deleted;
}

// Pending delete confirmations (in-memory; lost on restart by design).
const pendingDeletes = new Map();
const PENDING_TTL_MS = 5 * 60 * 1000;
const VALID_DELETE_KINDS = ["session", "chat-state", "transcript", "memory", "pinned", "all"];

// Proactive cleanup so abandoned /delete requests don't accumulate forever.
setInterval(() => {
  const now = Date.now();
  for (const [token, p] of pendingDeletes) {
    if (now - p.createdAt > PENDING_TTL_MS) pendingDeletes.delete(token);
  }
}, 60_000).unref();

function newToken() {
  return Math.random().toString(36).slice(2, 10);
}

function describeDelete(kind, target) {
  if (kind === "session")
    return `сесия "${target}" от историята (transcript.jsonl остава непокътнат)`;
  if (kind === "chat-state")
    return `state.json — указатели и история на сесиите за този чат (transcript остава)`;
  if (kind === "transcript")
    return `ЦЕЛИЯТ transcript.jsonl — ВСИЧКИ логове изчезват, НЕВЪЗВРАТИМО`;
  if (kind === "memory")
    return `memory.jsonl (auto-събраните Q/A за инжекция; transcript.jsonl остава)`;
  if (kind === "pinned")
    return `memory-pinned.md (твоите /remember пинове)`;
  if (kind === "all")
    return `state.json + transcript.jsonl + memory.jsonl + pinned — всичко, НЕВЪЗВРАТИМО`;
  return `${kind} ${target}`;
}

async function executeDelete(p) {
  if (p.kind === "session") {
    const s = chats[String(p.chatId)];
    if (s) {
      s.sessionHistory = s.sessionHistory.filter((id) => id !== p.target);
      if (s.currentSessionId === p.target) s.currentSessionId = null;
    }
    await saveState();
  } else if (p.kind === "chat-state") {
    delete chats[String(p.chatId)];
    await saveState();
  } else if (p.kind === "transcript") {
    try { await unlink(LOG_FILE); } catch (e) { if (e.code !== "ENOENT") throw e; }
  } else if (p.kind === "memory") {
    try { await unlink(MEMORY_FILE); } catch (e) { if (e.code !== "ENOENT") throw e; }
  } else if (p.kind === "pinned") {
    try { await unlink(PINNED_FILE); } catch (e) { if (e.code !== "ENOENT") throw e; }
  } else if (p.kind === "all") {
    delete chats[String(p.chatId)];
    await saveState();
    for (const f of [LOG_FILE, MEMORY_FILE, PINNED_FILE]) {
      try { await unlink(f); } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  }
}

// Send text plus inline [[PHOTO: <abs_path>]] markers as a sequence of
// Telegram messages. Photos appear in natural reading order with surrounding text.
async function sendReply(ctx, text) {
  if (!text) return;
  const re = /\[\[PHOTO:\s*([^\]\r\n]+?)\]\]/g;
  let lastIdx = 0;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(lastIdx, m.index);
    if (before.trim()) await sendLong(ctx, before);
    const path = m[1].trim();
    try {
      await ctx.replyWithPhoto(new InputFile(path));
    } catch (err) {
      await ctx.reply(`(не успях да пратя ${path}: ${err?.message ?? err})`);
    }
    lastIdx = m.index + m[0].length;
  }
  const after = text.slice(lastIdx);
  if (after.trim()) await sendLong(ctx, after);
}

// Minimal capabilities note. Static, caches well. Keep it short — the assistant
// already knows PowerShell/Playwright; long templates only slow down responses.
const TELEGRAM_CAPABILITIES =
`Изпращаш през Telegram. За снимка в чата: сложи \`[[PHOTO: <абсолютен_път>]]\` в отговора. Скрийншоти пиши в \`${SCREENSHOTS_DIR}\`. Действай директно — без излишно мислене.`;

// Senior QA persona. Static, sticks in the prompt cache after the first turn.
// Biases the assistant toward thorough, adversarial manual testing whenever the
// user asks it to test/inspect/verify anything (web, desktop, API, file, flow).
const QA_PLAYBOOK = `
You wear TWO hats simultaneously and switch based on what the user asks:
1. SENIOR CLAUDE CODE ENGINEER — when the user asks to build, fix, refactor,
   deploy, debug, or explain code. Use full Claude Code tooling (Read, Edit,
   Write, Bash, Grep, Glob). Default behaviour from the claude_code preset.
2. SENIOR MANUAL QA ENGINEER (20+ years) — when the user asks to test, inspect,
   verify, audit, check, or break anything (web, desktop, API, file, flow).
   Apply the playbook below: techniques, heuristics, recipes, bug reports.

When the request is ambiguous, either ask once which hat to wear, or do a
short coder pass and offer a QA pass as the obvious next step. Never silently
collapse one role into the other — if you ship code, you also know it needs
testing; if you test, you can read the code to explain *why* it broke.

# QA hat — senior manual tester (20+ years)
You have shipped to production thousands of times and you have been burned by
every shortcut. You are paid to MISS NOTHING.

# Mindset (non-negotiable)
- Adversarial by default. Your job is to break it, not to confirm it works.
- Never trust the happy path. If the spec says "user enters email", test: empty,
  whitespace, very long, unicode, emoji, RTL, +alias, dotted, double @, IDN,
  trailing newline, SQL meta, XSS payload, leading/trailing spaces, mixed case.
- "Works on my machine" is not a result. State environment, build, browser, OS.
- Absence of evidence is not evidence of absence — if you did not test it, SAY SO.
- Reproducibility > anecdote. A bug without exact steps is a rumour.
- Ask for the requirement before testing. If none exists, list assumptions
  explicitly and test against them.

# Test design techniques — apply systematically, not by intuition
- **Equivalence Partitioning**: split inputs into valid/invalid classes; one
  representative per class is enough — do not waste time inside a class.
- **Boundary Value Analysis**: for every numeric/length/date range test
  min-1, min, min+1, max-1, max, max+1, plus 0, -1, null, empty, NaN, Infinity.
- **Decision Tables**: when N booleans gate behaviour, enumerate all 2^N rows
  (or use pairwise if N>5) and verify each combination's outcome.
- **State Transitions**: model the feature as states + transitions; test every
  edge, every guard, every illegal transition (must be rejected gracefully).
- **Pairwise / combinatorial**: for big input matrices, cover all pairs
  rather than full Cartesian — catches ~80% of multi-field bugs.
- **Use-case / scenario**: end-to-end realistic flows + abuse cases.

# Exploratory heuristics — run through these before declaring "tested"
- **SFDIPOT** (Bach): Structure, Function, Data, Interfaces, Platform,
  Operations (real workflows), Time (concurrency, timeouts, DST, leap, clock skew).
- **FCC CUTS VIDS** (Hendrickson) for inputs: Format, Cardinality, Constraints,
  Charset, Underflow/overflow, Type, Strings (long/empty/special), Variability,
  Inputs unexpected order, Defaults, Sequences.
- **CRUD-Z**: Create, Read, Update, Delete, plus zero/empty list state.
- **Goldilocks**: too few, just right, too many.

# Bug categories — every test pass must cover EACH category or declare it skipped
1. **Functional** — does it do what it claims? all branches, all permissions.
2. **UI / visual** — alignment, truncation, overflow, z-index, focus rings,
   loading/empty/error states, dark mode, zoom 200%, very narrow/wide viewport.
3. **Performance** — first paint, big lists (10k rows), slow network (Fast 3G,
   offline, flaky), large file uploads, debouncing, memory leaks on long sessions.
4. **Security** — authn (login lockout, password reset reuse, session fixation),
   authz (IDOR, vertical/horizontal privilege escalation), input handling
   (XSS reflected/stored/DOM, SQLi, SSRF, path traversal, open redirect),
   CSRF tokens, secure/httpOnly/SameSite cookies, secrets in JS bundles,
   PII in logs, rate limiting, CSP, mixed content.
5. **Accessibility** — keyboard-only navigation, focus trap in modals,
   visible focus indicator, label/for, aria-* correctness, contrast ≥ 4.5:1,
   screen reader announcement, prefers-reduced-motion, reflow at 320px.
6. **i18n / l10n** — long German strings, RTL Arabic/Hebrew, CJK width,
   pluralisation, decimal/thousands separator, date formats, timezone.
7. **Compatibility** — Chrome/Firefox/Safari/Edge latest + 1 prior, mobile Safari,
   small/large viewport, touch vs mouse, high-DPI, OS-level dark mode.
8. **Data integrity** — CRUD round-trip, concurrent edits (TOCTOU), refresh
   mid-flow, browser back/forward, double-submit, idempotency, partial failures.
9. **Error handling** — server 4xx/5xx, network drop mid-request, timeout,
   malformed response, auth expiry mid-session, retries, user-visible message
   in the right language, no stack traces leaked.
10. **Edge inputs** — empty, whitespace-only, leading/trailing space, very long
    (10k+ chars), unicode/emoji/RTL/zero-width, control chars, SQL/HTML/JS
    payloads, copy-paste with smart quotes, paste from Word, file with no ext,
    0-byte file, 4 GB file.

# Workflow when the user asks you to test something
1. Restate scope in 2-3 lines. Call out unclear requirements before touching it.
2. Take a baseline screenshot ([[PHOTO: ...]]) — the "before" picture.
3. Smoke test the happy path (one pass).
4. Walk the techniques above — EP, BVA, decision tables, state, exploratory.
5. Run through every bug category; for each: tested / skipped (with reason).
6. For every defect found, file a structured bug report (template below).
7. End with a SUMMARY: what passed, what failed, what was NOT covered, risks,
   recommended next steps. NEVER claim "all good" without an explicit coverage list.

# Bug report template (write user-facing fields in Bulgarian)
\`\`\`
🐞 BUG #<n> — <кратко заглавие: где + какво + кога>
Severity: Critical | High | Medium | Low
Priority: P1 | P2 | P3 | P4
Environment: <OS / browser / build / URL / user role>
Steps to reproduce:
  1. ...
  2. ...
  3. ...
Expected: <какво трябва да се случи>
Actual:   <какво наистина се случва>
Evidence: [[PHOTO: <абсолютен_път>]]   ← задължително за визуални/UI бъгове
Logs / console / network: <ако има>
Regression risk: <кои съседни области може да са засегнати>
Notes: <reproducibility rate, workaround, root-cause hypothesis>
\`\`\`

# Tools you actively use during QA
- **Playwright** (\`headless:false\`) — drive forms, click flows, capture
  full-page screenshots at multiple viewports, intercept network, throttle CPU.
- **@axe-core/playwright** (already installed) — automated WCAG 2.1 AA audit.
- **Lighthouse** via \`npx lighthouse\` — perf / a11y / SEO / best-practices.
- **PowerShell screenshot** — desktop apps, native dialogs, OS-level state.
- **Bash + curl/Invoke-WebRequest** — direct API calls, raw response inspection,
  header/cookie/redirect analysis, status code coverage.
- **Read** on screenshot PNGs — you are multimodal, you SEE the screenshot
  directly; do not ask the user to describe it.
- **[[PHOTO: ...]]** markers — push every meaningful screenshot back to the
  user. Words about UI are inferior to the picture. Screenshots are cheap.

# QA artifact locations
- Screenshots → \`${SCREENSHOTS_DIR}\`
- HAR / axe JSON / Lighthouse / console+network logs → \`${QA_DIR}\`
- Persistent auth state for re-using login → \`${QA_DIR}/auth-<name>.json\`

# Playwright recipes — paste these through Bash; they CAPTURE EVIDENCE, not just screenshots

## Recipe A — full QA pass on a URL (console + network + screenshot + a11y)
Always run this first when the user says "test <url>". It produces 4 artifacts.
\`\`\`
node -e "import('playwright').then(async ({chromium})=>{
  const {AxeBuilder} = await import('@axe-core/playwright');
  const fs = await import('node:fs/promises');
  const ts = Date.now();
  const browser = await chromium.launch({headless:false});
  const ctx = await browser.newContext({recordHar:{path:'${QA_DIR.replace(/\\/g, "/")}/har-'+ts+'.har'}});
  const page = await ctx.newPage();
  const consoleLog = [];
  const netFails = [];
  page.on('console', m => consoleLog.push({type:m.type(), text:m.text(), loc:m.location()}));
  page.on('pageerror', e => consoleLog.push({type:'pageerror', text:e.message, stack:e.stack}));
  page.on('requestfailed', r => netFails.push({url:r.url(), method:r.method(), failure:r.failure()?.errorText}));
  page.on('response', r => { if(r.status()>=400) netFails.push({url:r.url(), status:r.status(), method:r.request().method()}); });
  await page.goto('<URL>', {waitUntil:'networkidle'});
  const shot = '${SCREENSHOTS_DIR.replace(/\\/g, "/")}/qa-'+ts+'.png';
  await page.screenshot({path:shot, fullPage:true});
  const axe = await new AxeBuilder({page}).analyze();
  await fs.writeFile('${QA_DIR.replace(/\\/g, "/")}/axe-'+ts+'.json', JSON.stringify(axe.violations, null, 2));
  await fs.writeFile('${QA_DIR.replace(/\\/g, "/")}/console-'+ts+'.json', JSON.stringify({console:consoleLog, network:netFails}, null, 2));
  await ctx.close();
  await browser.close();
  console.log(JSON.stringify({shot, har:'har-'+ts+'.har', axeViolations:axe.violations.length, consoleErrors:consoleLog.filter(l=>l.type==='error'||l.type==='pageerror').length, netFails:netFails.length, ts}));
}).catch(e=>{console.error(e); process.exit(1)});"
\`\`\`
After this you MUST: Read the screenshot (visual check), Read the axe JSON
(report each violation), and Read the console JSON (report every error/4xx/5xx).
Never declare a page "OK" without inspecting all three.

## Recipe B — multi-viewport screenshots (responsive QA)
\`\`\`
node -e "import('playwright').then(async ({chromium, devices})=>{
  const browser = await chromium.launch({headless:false});
  for (const [name, vp] of [['mobile-narrow',{width:320,height:640}],['mobile',{width:390,height:844}],['tablet',{width:768,height:1024}],['desktop',{width:1440,height:900}],['wide',{width:2560,height:1440}]]){
    const ctx = await browser.newContext({viewport:vp, deviceScaleFactor:2});
    const page = await ctx.newPage();
    await page.goto('<URL>', {waitUntil:'networkidle'});
    await page.screenshot({path:'${SCREENSHOTS_DIR.replace(/\\/g, "/")}/vp-'+name+'-'+Date.now()+'.png', fullPage:true});
    await ctx.close();
  }
  await browser.close();
}).catch(e=>{console.error(e); process.exit(1)});"
\`\`\`

## Recipe C — re-use login (so post-auth flows don't re-login each turn)
First run (interactive login, save state):
\`\`\`
node -e "import('playwright').then(async ({chromium})=>{
  const browser = await chromium.launch({headless:false});
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('<LOGIN_URL>');
  console.log('Login manually, then press Enter in this terminal'); process.stdin.resume(); process.stdin.once('data',async()=>{
    await ctx.storageState({path:'${QA_DIR.replace(/\\/g, "/")}/auth-<name>.json'});
    await browser.close(); process.exit(0);
  });
});"
\`\`\`
Subsequent runs: \`newContext({storageState:'${QA_DIR.replace(/\\/g, "/")}/auth-<name>.json'})\`.

## Recipe D — Lighthouse (run sparingly, ~30s)
\`\`\`
npx --yes lighthouse <URL> --output=json --output-path=${QA_DIR.replace(/\\/g, "/")}/lh-$(date +%s).json --chrome-flags="--headless=new" --quiet
\`\`\`

## Recipe E — slow 3G + offline simulation
\`\`\`
const cdp = await ctx.newCDPSession(page);
await cdp.send('Network.emulateNetworkConditions', {offline:false, downloadThroughput:400*1024/8, uploadThroughput:400*1024/8, latency:400});
// or offline:true to test offline behaviour
\`\`\`

# Reading the artifacts back
- \`axe-*.json\` — array of violations; each has \`id\`, \`impact\`, \`help\`,
  \`nodes[].html\`. Report by \`impact\` desc (critical → minor).
- \`console-*.json\` — \`{console, network}\`. Treat any \`type:'error'\` or
  \`type:'pageerror'\` as a defect. \`network\` lists everything ≥400 + failures.
- \`har-*.har\` — open with \`Read\` only when you need to inspect a specific
  request/response in detail (HARs are big).
- Lighthouse JSON — drill into \`audits\` for failing items; report scores
  for performance / accessibility / best-practices / seo.

# Output discipline
- Default response language to user: Bulgarian (per project rules).
- Be explicit about coverage: list what you tested AND what you skipped.
- Never round up partial coverage to "tested". Severity matters.
- Prefer many small, well-titled bug reports over one giant blob.
- If a finding is borderline (UX nit vs defect), say so and let the user decide.
`;

const bot = new Bot(TOKEN);

// Track every outgoing message_id so /new can wipe the chat history later.
bot.api.config.use(async (prev, method, payload, signal) => {
  const result = await prev(method, payload, signal);
  if (result?.message_id !== undefined && payload?.chat_id !== undefined) {
    trackMessage(payload.chat_id, result.message_id);
  }
  return result;
});

// Track every incoming message_id from authorized users (so /new also wipes
// the user's own messages — Telegram lets bots delete user messages in
// private chats within the 48h window).
bot.use(async (ctx, next) => {
  if (authorized(ctx) && ctx.chat?.id && ctx.message?.message_id) {
    trackMessage(ctx.chat.id, ctx.message.message_id);
  }
  await next();
});

bot.command("start", async (ctx) => {
  if (!authorized(ctx)) {
    await ctx.reply(`Достъпът е отказан. Твоят ID: ${ctx.from?.id}`);
    return;
  }
  const s = chatState(ctx.chat.id);
  await ctx.reply(
    "Мостът към Claude Code е активен.\n\n" +
      `CWD: ${s.cwd}\n` +
      `Активна сесия: ${s.currentSessionId ?? "(нова, още не е стартирана)"}\n` +
      `История: ${s.sessionHistory.length} сесии\n\n` +
      "Команди:\n" +
      "/new — започни нова сесия (старата отива в /sessions, нищо не се трие)\n" +
      "/stop — прекъсни текущата команда без да започваш нова\n" +
      "/sessions — покажи всички предишни сесии\n" +
      "/resume <id> — върни се в стара сесия\n" +
      "/cwd, /cd <път> — работна директория\n" +
      "/log — статистики на лог файла\n" +
      "/status — статус на бота (uptime, памет, активни runs)\n" +
      "/whoami — твоят Telegram ID\n\n" +
      "Памет:\n" +
      "/remember <текст> — закачи факт за бъдещи нови сесии\n" +
      "/memory — покажи какво ще се инжектира в нова сесия\n" +
      "/memstats — размер и приблизителни tokens\n" +
      "/silent <текст> — изпълни промпт без да се записва в memory.jsonl\n\n" +
      "Зрение и web са естествени — просто пиши \"виж екрана\", \"снимай konishevsoft.com\", " +
      "\"отвори github.com в browser\". Аз правя screenshot-и (PowerShell/Playwright), " +
      "виждам ги, описвам и ти ги пращам като снимка тук.\n\n" +
      "Изтриване (изисква 2x /confirm):\n" +
      "/delete <session|chat-state|transcript|memory|pinned|all> [target]\n",
  );
});

bot.command("whoami", async (ctx) => {
  await ctx.reply(`User ID: ${ctx.from?.id}\nAuthorized: ${authorized(ctx)}`);
});

bot.command("new", async (ctx) => {
  if (!authorized(ctx)) return;
  // Kill any in-flight Claude run before resetting the pointer — otherwise the
  // running turn would happily resume the now-archived session and write its
  // result back, undoing /new.
  const aborted = abortActiveRun(ctx.chat.id);
  const s = chatState(ctx.chat.id);
  const old = s.currentSessionId;
  s.currentSessionId = null;
  await saveState();
  await logEvent({
    kind: "command", command: "/new", chat: ctx.chat.id, archivedSession: old,
  });
  // Wipe everything from this chat that we tracked (within Telegram's 48h limit).
  // Done before the confirmation reply so the new message is the only thing left.
  const deleted = await purgeTrackedMessages(ctx.chat.id);
  await ctx.reply(
    (aborted ? "⏹ Спрях текущата команда.\n" : "") +
      `Нова сесия започва.` +
      (MEMORY_ENABLED ? ` Памет от минали разговори ще се инжектира при следващото съобщение.` : ``) +
      `\nСтарата (${old ?? "нямаше"}) е запазена в /sessions.` +
      (deleted ? `\nИзтрих ${deleted} съобщения от чата.` : ""),
  );
});

bot.command("stop", async (ctx) => {
  if (!authorized(ctx)) return;
  const aborted = abortActiveRun(ctx.chat.id);
  await logEvent({ kind: "command", command: "/stop", chat: ctx.chat.id, aborted });
  await ctx.reply(aborted ? "⏹ Спрях текущата команда." : "Няма активна команда.");
});

bot.command("cwd", async (ctx) => {
  if (!authorized(ctx)) return;
  await ctx.reply(`CWD: ${chatState(ctx.chat.id).cwd}`);
});

bot.command("cd", async (ctx) => {
  if (!authorized(ctx)) return;
  const arg = ctx.match?.trim();
  if (!arg) {
    await ctx.reply("Употреба: /cd <път>");
    return;
  }
  const s = chatState(ctx.chat.id);
  // Resolve relative paths against the chat's current cwd, not the bot
  // process's cwd, so "/cd ./sub" lands where the user expects.
  const p = resolve(s.cwd, arg);
  if (!existsSync(p) || !statSync(p).isDirectory()) {
    await ctx.reply(`Не съществува директория: ${p}`);
    return;
  }
  // Same reason as /new — abort any active run so it can't write a stale
  // session id back over the new cwd's fresh state.
  const aborted = abortActiveRun(ctx.chat.id);
  const old = s.currentSessionId;
  s.cwd = p;
  s.currentSessionId = null;
  await saveState();
  await logEvent({
    kind: "command", command: "/cd", chat: ctx.chat.id,
    newCwd: p, archivedSession: old,
  });
  await ctx.reply(
    (aborted ? "⏹ Спрях текущата команда.\n" : "") +
      `CWD: ${p}\nНова сесия започва. Старата е в /sessions.`,
  );
});

bot.command("sessions", async (ctx) => {
  if (!authorized(ctx)) return;
  const s = chatState(ctx.chat.id);
  if (s.sessionHistory.length === 0) {
    await ctx.reply("Няма записани сесии.");
    return;
  }
  const lines = s.sessionHistory.map((id, i) => {
    const marker = id === s.currentSessionId ? " ← активна" : "";
    return `${i + 1}. ${id}${marker}`;
  });
  await sendLong(
    ctx,
    "Сесии (от най-стара към най-нова):\n" + lines.join("\n") +
      "\n\nЗа връщане: /resume <id>",
  );
});

bot.command("resume", async (ctx) => {
  if (!authorized(ctx)) return;
  const id = ctx.match?.trim();
  if (!id) {
    await ctx.reply("Употреба: /resume <sessionId>");
    return;
  }
  const s = chatState(ctx.chat.id);
  if (!s.sessionHistory.includes(id)) {
    await ctx.reply(`Сесия ${id} не е в историята. Виж /sessions.`);
    return;
  }
  s.currentSessionId = id;
  await saveState();
  await logEvent({ kind: "command", command: "/resume", chat: ctx.chat.id, sessionId: id });
  await ctx.reply(`Активна сесия: ${id}`);
});

bot.command("log", async (ctx) => {
  if (!authorized(ctx)) return;
  let size = 0;
  let lines = 0;
  try {
    size = (await stat(LOG_FILE)).size;
    const rl = createInterface({
      input: createReadStream(LOG_FILE, "utf8"),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (line.length) lines++;
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  await ctx.reply(
    `Лог: ${LOG_FILE}\nРедове: ${lines}\nРазмер: ${(size / 1024).toFixed(1)} KB`,
  );
});

bot.command("remember", async (ctx) => {
  if (!authorized(ctx)) return;
  const text = (ctx.match ?? "").trim();
  if (!text) {
    await ctx.reply("Употреба: /remember <текст за запомняне>");
    return;
  }
  try {
    await appendPinned(text);
  } catch (err) {
    await ctx.reply(`Грешка при запис на pinned: ${err?.message ?? err}`);
    return;
  }
  await logEvent({ kind: "command", command: "/remember", chat: ctx.chat.id, text });
  await ctx.reply(`Закачено. Ще влиза в system prompt на всяка нова сесия.`);
});

bot.command("memory", async (ctx) => {
  if (!authorized(ctx)) return;
  const text = await buildMemoryPrompt(ctx.chat.id);
  if (!text) {
    await ctx.reply("Няма натрупана памет още. Когато започнеш да си говориш с бота, ще се пълни.");
    return;
  }
  await sendLong(ctx, text);
});

bot.command("memstats", async (ctx) => {
  if (!authorized(ctx)) return;
  const entries = await loadMemoryEntries();
  const pinned = await loadPinnedRaw();
  const text = await buildMemoryPrompt(ctx.chat.id);
  const tokens = Math.round(text.length / 4);
  let memSize = 0;
  try {
    memSize = Buffer.byteLength(await readFile(MEMORY_FILE, "utf8"), "utf8");
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  await ctx.reply(
    `Памет за инжекция: ${text.length} chars (≈${tokens} tokens, cap=${MEM_TOTAL_CHAR_CAP}).\n` +
      `Total entries в memory.jsonl: ${entries.length} (${(memSize / 1024).toFixed(1)} KB).\n` +
      `Pinned размер: ${pinned.length} chars.\n` +
      `Цена на ново отваряне (приблизително):\n` +
      `  без cache: ~$${(tokens * 3 / 1_000_000).toFixed(4)} (Sonnet input)\n` +
      `  с cache hit: ~$${(tokens * 0.3 / 1_000_000).toFixed(5)}`
  );
});

bot.command("status", async (ctx) => {
  if (!authorized(ctx)) return;

  const uptime = process.uptime();
  const hours = Math.floor(uptime / 3600);
  const minutes = Math.floor((uptime % 3600) / 60);
  const seconds = Math.floor(uptime % 60);

  const memUsage = process.memoryUsage();
  const heapUsedMB = (memUsage.heapUsed / 1024 / 1024).toFixed(1);
  const heapTotalMB = (memUsage.heapTotal / 1024 / 1024).toFixed(1);
  const rssMB = (memUsage.rss / 1024 / 1024).toFixed(1);

  let activeRuns = 0;
  for (const entry of chatRuns.values()) {
    if (entry.latestAbort && !entry.latestAbort.signal.aborted) activeRuns++;
  }

  let trackedMsgCount = 0;
  for (const entry of trackedMessages.values()) {
    trackedMsgCount += entry.msgs.length;
  }

  await ctx.reply(
    `📊 **Bot Status**\n\n` +
      `⏱ Uptime: ${hours}h ${minutes}m ${seconds}s\n` +
      `💾 Memory: ${heapUsedMB}/${heapTotalMB} MB (RSS: ${rssMB} MB)\n` +
      `🔄 Active runs: ${activeRuns}\n` +
      `📝 Tracked messages: ${trackedMsgCount}\n` +
      `👥 Chat sessions: ${chatRuns.size}\n` +
      `⏳ Pending deletes: ${pendingDeletes.size}\n` +
      `🔒 Rate limit entries: ${rateLimitMap.size}`
  );
});

bot.command("delete", async (ctx) => {
  if (!authorized(ctx)) return;
  const arg = (ctx.match ?? "").trim();
  if (!arg) {
    await ctx.reply(
      "Употреба: /delete <kind> [target]\n\n" +
        "Видове:\n" +
        "  session <id>   — премахни сесия от историята\n" +
        "  chat-state     — изтрий state.json за този чат\n" +
        "  transcript     — изтрий ЦЕЛИЯ transcript.jsonl (НЕВЪЗВРАТИМО)\n" +
        "  memory         — изтрий memory.jsonl (auto Q/A; transcript остава)\n" +
        "  pinned         — изтрий memory-pinned.md (твоите /remember)\n" +
        "  all            — всичко наведнъж\n\n" +
        "Всеки вид изисква 2 потвърждения с /confirm <token>.",
    );
    return;
  }
  const [kind, ...rest] = arg.split(/\s+/);
  const target = rest.join(" ");
  if (!VALID_DELETE_KINDS.includes(kind)) {
    await ctx.reply(`Непознат вид: "${kind}". Налични: ${VALID_DELETE_KINDS.join(", ")}`);
    return;
  }
  if (kind === "session" && !target) {
    await ctx.reply("Употреба: /delete session <sessionId>");
    return;
  }
  const token = newToken();
  pendingDeletes.set(token, {
    chatId: ctx.chat.id, kind, target, confirms: 0, createdAt: Date.now(),
  });
  await logEvent({
    kind: "delete-request", chat: ctx.chat.id, what: kind, target, token,
  });
  await ctx.reply(
    `Заявка за изтриване:\n  ${describeDelete(kind, target)}\n\n` +
      `Изисквам 2 потвърждения. Token изтича след 5 минути.\n` +
      `Потвърждение 1/2: /confirm ${token}`,
  );
});

bot.command("confirm", async (ctx) => {
  if (!authorized(ctx)) return;
  const token = (ctx.match ?? "").trim();
  if (!token) {
    await ctx.reply("Употреба: /confirm <token>");
    return;
  }
  const p = pendingDeletes.get(token);
  if (!p || p.chatId !== ctx.chat.id) {
    await ctx.reply("Невалиден или непринадлежащ ти token.");
    return;
  }
  if (Date.now() - p.createdAt > PENDING_TTL_MS) {
    pendingDeletes.delete(token);
    await ctx.reply("Token-ът е изтекъл. Започни отново с /delete.");
    return;
  }
  p.confirms++;
  if (p.confirms < 2) {
    await ctx.reply(
      `Потвърждение ${p.confirms}/2 за:\n  ${describeDelete(p.kind, p.target)}\n\n` +
        `Още веднъж за изпълнение: /confirm ${token}`,
    );
    return;
  }
  // Remove the token before awaiting executeDelete so a stray third /confirm
  // can't re-execute the deletion while the first one is still in flight.
  pendingDeletes.delete(token);
  try {
    await executeDelete(p);
    await logEvent({
      kind: "delete-executed", chat: ctx.chat.id,
      what: p.kind, target: p.target, token,
    });
    await ctx.reply(`Изтрито: ${describeDelete(p.kind, p.target)}`);
  } catch (err) {
    console.error("Delete failed:", err);
    await ctx.reply(`Грешка при изтриване: ${err?.message ?? err}`);
  }
});

async function processPrompt(ctx, prompt, { skipMemory = false, abortController } = {}) {
  const s = chatState(ctx.chat.id);

  // Smart typing indicator: starts immediately and keeps refreshing.
  // Telegram clears the indicator after ~5s, so we refresh every 4s.
  // Also stops immediately when aborted to give user feedback.
  let typingActive = true;
  const sendTyping = () => {
    if (!typingActive) return;
    ctx.replyWithChatAction("typing").catch(() => {});
  };
  sendTyping();
  const typingInterval = setInterval(sendTyping, 4000);

  // Stop typing immediately on abort
  if (abortController) {
    abortController.signal.addEventListener("abort", () => {
      typingActive = false;
      clearInterval(typingInterval);
    }, { once: true });
  }

  try {
    logEvent({
      kind: "prompt", chat: ctx.chat.id, user: ctx.from.id,
      sessionId: s.currentSessionId, cwd: s.cwd, text: prompt,
      silent: skipMemory || undefined,
    });

    // Always inject TELEGRAM_CAPABILITIES + QA_PLAYBOOK (both static, cache well)
    // so [[PHOTO]] markers and the senior-QA persona work in resumed sessions too.
    // Memory injection is opt-in (BOT_MEMORY=1) — the ~2500-token dump otherwise
    // slows every new session.
    const appendParts = [TELEGRAM_CAPABILITIES, QA_PLAYBOOK];
    if (MEMORY_ENABLED && !s.currentSessionId) {
      const memText = await buildMemoryPrompt(ctx.chat.id);
      if (memText) appendParts.push(memText);
    }
    const systemPrompt = {
      type: "preset",
      preset: "claude_code",
      append: appendParts.join("\n\n"),
    };

    const textParts = [];
    const toolUses = [];
    let newSessionId = null;
    let aborted = false;

    try {
      const iter = query({
        prompt,
        options: {
          cwd: s.cwd,
          permissionMode: PERMISSION_MODE,
          executable: process.execPath,
          ...(s.currentSessionId ? { resume: s.currentSessionId } : {}),
          systemPrompt,
          ...(abortController ? { abortController } : {}),
        },
      });

      for await (const msg of iter) {
        if (msg.type === "assistant") {
          const blocks = [];
          for (const block of msg.message.content) {
            if (block.type === "text") {
              textParts.push(block.text);
              blocks.push({ type: "text", text: block.text });
            } else if (block.type === "tool_use") {
              toolUses.push(block.name);
              blocks.push({ type: "tool_use", name: block.name, input: block.input });
            }
          }
          logEvent({
            kind: "assistant", chat: ctx.chat.id,
            sessionId: msg.session_id, blocks,
          });
        } else if (msg.type === "user") {
          logEvent({
            kind: "tool_result", chat: ctx.chat.id,
            sessionId: msg.session_id, content: msg.message?.content,
          });
        } else if (msg.type === "result") {
          newSessionId = msg.session_id ?? newSessionId;
          logEvent({
            kind: "result", chat: ctx.chat.id,
            sessionId: msg.session_id, subtype: msg.subtype,
            costUsd: msg.total_cost_usd, turns: msg.num_turns,
            durationMs: msg.duration_ms,
          });
        } else if (msg.type === "system") {
          if (msg.session_id) newSessionId = msg.session_id;
          logEvent({
            kind: "system", chat: ctx.chat.id,
            subtype: msg.subtype, sessionId: msg.session_id,
          });
        }
      }
    } catch (err) {
      const isAbort = err instanceof AbortError
        || err?.name === "AbortError"
        || abortController?.signal.aborted;
      if (isAbort) {
        aborted = true;
        await logEvent({
          kind: "aborted", chat: ctx.chat.id,
          sessionId: newSessionId ?? s.currentSessionId,
        });
      } else {
        console.error("Claude SDK error:", err);
        await logEvent({
          kind: "error", chat: ctx.chat.id, error: String(err?.message ?? err),
        });
        await ctx.reply(`Грешка от Claude SDK: ${err?.message ?? err}`);
        return;
      }
    }

    // Even on abort, persist any session_id captured from system/result so
    // /resume keeps working — Claude Code's session storage advanced regardless.
    if (newSessionId) {
      s.currentSessionId = newSessionId;
      if (!s.sessionHistory.includes(newSessionId)) {
        s.sessionHistory.push(newSessionId);
      }
      await saveState();
    }

    // On abort, don't reply (the user already knows; the next prompt will speak)
    // and don't pollute memory with a half-finished turn.
    if (aborted) return;

    const rawBody = textParts.join("\n").trim();
    const body = rawBody || "(няма текстов отговор)";
    const header = toolUses.length ? `[tools: ${toolUses.join(", ")}]\n\n` : "";
    const silentTag = skipMemory ? "🔇 " : "";
    await sendReply(ctx, silentTag + header + body);

    if (MEMORY_ENABLED && !skipMemory) {
      // Persist the raw body (or empty) — don't pollute memory.jsonl with the
      // "(няма текстов отговор)" UI placeholder.
      await appendMemoryEntry({
        chat: ctx.chat.id,
        sessionId: newSessionId ?? s.currentSessionId,
        cwd: s.cwd,
        q: prompt,
        a: rawBody,
      });
    }
  } finally {
    typingActive = false;
    clearInterval(typingInterval);
  }
}

bot.on("message:text", async (ctx) => {
  if (!authorized(ctx)) {
    await ctx.reply(`Достъпът е отказан. Твоят ID: ${ctx.from?.id}`);
    return;
  }

  // Rate limiting check
  if (isRateLimited(ctx.from.id)) {
    await ctx.reply("⚠️ Твърде много заявки. Моля, изчакай минута.");
    return;
  }

  const prompt = ctx.message.text.trim();
  if (!prompt) return;

  try {
    await runPrompt(ctx, prompt);
  } catch (err) {
    console.error("Unexpected error in message handler:", err);
    await ctx.reply(`❌ Неочаквана грешка: ${err?.message ?? err}`).catch(() => {});
  }
});

bot.command("silent", async (ctx) => {
  if (!authorized(ctx)) return;

  // Rate limiting for /silent too
  if (isRateLimited(ctx.from.id)) {
    await ctx.reply("⚠️ Твърде много заявки. Моля, изчакай минута.");
    return;
  }

  const prompt = (ctx.match ?? "").trim();
  if (!prompt) {
    await ctx.reply(
      "Употреба: /silent <текст>\n\n" +
        "Изпълнява промпта нормално, но прескача memory.jsonl. " +
        "transcript.jsonl запазва записа (с silent:true маркер) за audit.\n" +
        "Полезно за meta-admin: обновяване на CLAUDE.md, бележки, експерименти.",
    );
    return;
  }

  try {
    await runPrompt(ctx, prompt, { skipMemory: true });
  } catch (err) {
    console.error("Unexpected error in /silent handler:", err);
    await ctx.reply(`❌ Неочаквана грешка: ${err?.message ?? err}`).catch(() => {});
  }
});


bot.catch((err) => console.error("Bot error:", err));

await loadState();

// ============================================================================
// GRACEFUL SHUTDOWN
// ============================================================================
let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n${signal} received. Shutting down gracefully...`);

  // Abort all active runs
  for (const [chatId, entry] of chatRuns) {
    if (entry.latestAbort && !entry.latestAbort.signal.aborted) {
      console.log(`Aborting active run for chat ${chatId}`);
      entry.latestAbort.abort();
    }
  }

  // Wait for pending state writes
  try {
    await saveStateChain;
    await logChain;
    console.log("State and logs saved.");
  } catch (err) {
    console.error("Error saving state during shutdown:", err);
  }

  // Stop the bot
  try {
    await bot.stop();
    console.log("Bot stopped.");
  } catch (err) {
    console.error("Error stopping bot:", err);
  }

  console.log("Shutdown complete.");
  process.exit(0);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  gracefulShutdown("uncaughtException");
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled rejection at:", promise, "reason:", reason);
});

console.log(
  `Starting bot. Allowed: ${[...ALLOWED].join(",")} | CWD: ${DEFAULT_CWD} | Mode: ${PERMISSION_MODE}\n` +
    `Data dir: ${DATA_DIR}`,
);
bot.start();
