import { Bot, InputFile } from "grammy";
import { query, AbortError } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, statSync, mkdirSync, createReadStream, readdirSync, readFileSync } from "node:fs";
import { readFile, writeFile, rename, appendFile, unlink, stat, readdir } from "node:fs/promises";
import { resolve, join, dirname, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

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
// Which filesystem settings the spawned Claude Code session loads. The SDK
// default is NONE (no ~/.claude/CLAUDE.md, no project CLAUDE.md, no
// .claude/rules, no skills), so bot sessions would silently ignore every
// project/user rule. Default to all three; "none" opts out.
const SETTING_SOURCES = (() => {
  const raw = (process.env.CLAUDE_SETTING_SOURCES ?? "user,project,local").trim().toLowerCase();
  if (raw === "none" || raw === "") return [];
  return raw.split(",").map((x) => x.trim()).filter((x) => ["user", "project", "local"].includes(x));
})();

const DATA_DIR = join(__dirname, "data");
const STATE_FILE = join(DATA_DIR, "state.json");
const LOG_FILE = join(DATA_DIR, "transcript.jsonl");
const MEMORY_FILE = join(DATA_DIR, "memory.jsonl");
const PINNED_FILE = join(DATA_DIR, "memory-pinned.md");
const SCREENSHOTS_DIR = join(DATA_DIR, "screenshots");
const QA_DIR = join(DATA_DIR, "qa"); // axe reports, HAR captures, Lighthouse JSON, console+network logs
const UPLOADS_DIR = join(DATA_DIR, "uploads"); // uploaded documents (PDF, txt, json, etc.)
// The bot's own workspace/ is only the TEMPLATE (README + task schema). The
// real team workspace lives in the session's cwd (<project>/workspace/), so
// specs/tasks/reviews are versioned with the project they describe and the
// relative paths in agents/*.md resolve correctly after /cd.
const WORKSPACE_TEMPLATE_DIR = join(__dirname, "workspace");
const AGENTS_DIR = join(__dirname, "agents"); // subagent definitions loaded into the SDK
const SCRIPTS_DIR = join(__dirname, "scripts"); // QA helper scripts (resolve playwright from the bot's node_modules)
const fwd = (p) => p.replace(/\\/g, "/"); // forward slashes for Node import()/Git Bash on Windows

// OpenAI API for Whisper (voice transcription) - optional
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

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
mkdirSync(UPLOADS_DIR, { recursive: true });

// ============================================================================
// SUBAGENTS - load agents/*.md into the SDK's `agents` map at startup so the
// orchestrator's Task tool can delegate to *real* subagents (correct model +
// tool scope), instead of the main session merely role-playing them from text.
// Each .md = YAML-ish frontmatter (name/description/tools/model) + body=prompt.
// ============================================================================
// Minimal frontmatter reader: `key: value` scalars plus either inline
// comma lists (`tools: Read, Bash`) or block lists (`skills:\n  - x`).
function parseFrontmatter(front) {
  const out = {};
  let listKey = null;
  for (const line of front.split(/\r?\n/)) {
    const item = line.match(/^\s+-\s*(.+)$/);
    if (item && listKey) {
      out[listKey].push(item[1].trim());
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value.trim() === "") {
      out[key] = [];
      listKey = key;
    } else {
      out[key] = value.trim();
      listKey = null;
    }
  }
  return out;
}

const asList = (v) =>
  Array.isArray(v) ? v : typeof v === "string" ? v.split(",").map((t) => t.trim()).filter(Boolean) : [];

// A gate is an agent whose FAIL blocks merge. Detected from the description
// only; scanning the body false-positives on agents that mention a "CI gate".
const isGateDescription = (d) => /\bgate\b|блокир/i.test(d ?? "");

function parseAgentFile(content) {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fm) return null;
  const [, front, body] = fm;
  const meta = parseFrontmatter(front);
  const description = typeof meta.description === "string" ? meta.description : "";
  let prompt = body.trim();
  if (!description || !prompt) return null;

  const def = { description, prompt };
  const tools = asList(meta.tools);
  const disallowed = asList(meta.disallowedTools);
  const skills = asList(meta.skills);
  // AgentDefinition (SDK 0.1.x) has no `skills` field. Honour it the only way
  // the SDK allows: tell the agent to load them, and make sure a restricted
  // tool list still contains the Skill tool.
  if (skills.length) {
    prompt += `\n\n## Skills\nПреди да започнеш, зареди с Skill tool: ${skills.join(", ")}.`;
    def.prompt = prompt;
    if (tools.length && !tools.includes("Skill")) tools.push("Skill");
  }
  if (tools.length) def.tools = tools;
  if (disallowed.length) def.disallowedTools = disallowed;
  const model = typeof meta.model === "string" ? meta.model : undefined;
  if (model && ["sonnet", "opus", "haiku", "inherit"].includes(model)) def.model = model;

  const unsupported = Object.keys(meta).filter(
    (k) => !["name", "description", "tools", "disallowedTools", "model", "color", "skills"].includes(k),
  );
  return { def, meta: { model: model ?? "inherit", description, isGate: isGateDescription(description) }, unsupported };
}

function loadSubagents() {
  const agents = {};
  const meta = {}; // name -> { model, description, isGate } (includes orchestrator, for /team)
  let files;
  try {
    files = readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
  } catch {
    return { agents, meta }; // no agents/ dir: bot still runs, orchestrator just can't delegate
  }
  for (const file of files) {
    const name = file.replace(/\.md$/, "");
    try {
      const parsed = parseAgentFile(readFileSync(join(AGENTS_DIR, file), "utf8"));
      if (!parsed) {
        console.warn(`[subagents] skipped ${file}: missing description or body`);
        continue;
      }
      if (parsed.unsupported.length) {
        console.warn(`[subagents] ${file}: frontmatter ignored by the SDK: ${parsed.unsupported.join(", ")}`);
      }
      meta[name] = parsed.meta;
      // orchestrator IS the main session, not a delegate
      if (name !== "orchestrator") agents[name] = parsed.def;
    } catch (err) {
      console.warn(`[subagents] failed to load ${file}: ${err?.message ?? err}`);
    }
  }
  return { agents, meta };
}

const { agents: SUBAGENTS, meta: AGENT_META } = loadSubagents();
console.log(
  `[subagents] loaded ${Object.keys(SUBAGENTS).length}: ${Object.keys(SUBAGENTS).join(", ") || "(none)"}`,
);

// ============================================================================
// HELPER: Run an executable with an argument array (no shell). This avoids
// shell-metacharacter injection and Windows cmd.exe quirks entirely - args are
// passed verbatim to the process, never interpolated into a command string.
// ============================================================================
function runFile(file, args, cwd = __dirname) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout.trim());
    });
  });
}

const runGit = (args, cwd = __dirname) => runFile("git", args, cwd);

// ============================================================================
// GITHUB HELPERS - all use arg arrays, so branch names / commit messages /
// PR titles can contain quotes, spaces, &, %, $(), etc. without breaking,
// and there is no shell to misinterpret bashisms on Windows.
// ============================================================================
async function gitBranch(name, cwd = __dirname) {
  // A leading "-" would be parsed by git as an option, not a branch name.
  if (name.startsWith("-")) throw new Error(`Невалидно име на branch: ${name}`);
  await runGit(["check-ref-format", "--branch", name], cwd).catch(() => {
    throw new Error(`Невалидно име на branch: ${name}`);
  });
  // Switch if it exists, create otherwise. Checking first (instead of
  // "try -b, fall back") keeps a real checkout error from being masked.
  let exists = true;
  try {
    await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], cwd);
  } catch {
    exists = false;
  }
  await runGit(exists ? ["checkout", name] : ["checkout", "-b", name], cwd);
  return { name, created: !exists };
}

// Files that must never be committed blindly from a phone. Templates such as
// .env.example are allowed.
const SENSITIVE_FILE_RE =
  /^(\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?|\.npmrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|jks|keystore|ppk)|.*credentials.*|secrets?\.(json|ya?ml|toml|env)|service[-_]?account.*\.json|settings\.local\.json)$/i;

// Parses `git status --porcelain -z` into [{ status, path }].
function parsePorcelainZ(out) {
  const parts = out.split("\0").filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i].slice(0, 2);
    entries.push({ status, path: parts[i].slice(3) });
    if (status[0] === "R" || status[0] === "C") i++; // skip rename/copy source path
  }
  return entries;
}

// Returns { hash, files } or { blocked: [paths] } or null (nothing to commit).
async function gitCommit(message, cwd = __dirname) {
  const raw = await runGit(["status", "--porcelain", "-z", "--untracked-files=all"], cwd);
  const entries = parsePorcelainZ(raw);
  if (entries.length === 0) return null;
  // Deleting a secret from the repo is fine; adding/modifying one is not.
  const blocked = entries
    .filter((e) => !e.status.includes("D") && SENSITIVE_FILE_RE.test(basename(e.path)))
    .map((e) => e.path);
  if (blocked.length) return { blocked };
  await runGit(["add", "-A"], cwd);
  await runGit(["commit", "-m", message], cwd);
  const hash = await runGit(["rev-parse", "--short", "HEAD"], cwd);
  return { hash, files: entries.map((e) => `${e.status.trim() || "?"} ${e.path}`) };
}

async function currentBranch(cwd = __dirname) {
  const branch = await runGit(["branch", "--show-current"], cwd);
  if (!branch) throw new Error("Не си на branch (detached HEAD).");
  return branch;
}

async function gitPush(branch, cwd = __dirname) {
  await runGit(["push", "-u", "origin", branch], cwd);
}

// No --base: gh uses the repository's default branch (main, master, ...).
async function gitCreatePR(title, body, cwd = __dirname) {
  const result = await runFile(
    "gh",
    ["pr", "create", "--title", title, "--body", body],
    cwd,
  );
  // Extract PR URL from output
  const urlMatch = result.match(/https:\/\/github\.com\/[^\s]+/);
  return urlMatch ? urlMatch[0] : result;
}

// ============================================================================
// COST TRACKING
// ============================================================================
let sessionCosts = new Map(); // chatId -> { totalUsd, turns }

function trackCost(chatId, costUsd, turns = 1) {
  const id = String(chatId);
  const entry = sessionCosts.get(id) || { totalUsd: 0, turns: 0, lastCost: 0 };
  entry.totalUsd += costUsd || 0;
  entry.turns += turns;
  entry.lastCost = costUsd || 0;
  sessionCosts.set(id, entry);
  return entry;
}

function getCostSummary(chatId) {
  const entry = sessionCosts.get(String(chatId));
  if (!entry) return null;
  return {
    total: entry.totalUsd.toFixed(4),
    turns: entry.turns,
    last: entry.lastCost.toFixed(4)
  };
}

// ============================================================================
// SCHEDULED TASKS
// ============================================================================
const scheduledTasks = new Map(); // id -> { chatId, intervalMs, description, intervalId, createdAt }
let scheduledIdCounter = 0;
// setInterval clamps any delay above 2^31-1 ms (~24.8 days) to 1 ms, which
// would fire the task continuously. Cap well below that.
const MAX_SCHEDULE_MINUTES = 35_000;

function addScheduledTask(chatId, intervalMs, action, description) {
  if (!(intervalMs >= 60_000 && intervalMs <= MAX_SCHEDULE_MINUTES * 60_000)) {
    throw new RangeError(`intervalMs out of range: ${intervalMs}`);
  }
  const id = ++scheduledIdCounter;
  const intervalId = setInterval(async () => {
    try {
      await action();
    } catch (err) {
      console.error(`Scheduled task ${id} failed:`, err);
    }
  }, intervalMs);
  intervalId.unref();
  scheduledTasks.set(id, { chatId, intervalMs, description, intervalId, createdAt: Date.now() });
  return id;
}

function removeScheduledTask(id, chatId) {
  const task = scheduledTasks.get(id);
  if (task && String(task.chatId) === String(chatId)) {
    clearInterval(task.intervalId);
    scheduledTasks.delete(id);
    return true;
  }
  return false;
}

// chatId -> { currentSessionId, cwd, sessionHistory: [id], sessionCwds: { id: cwd } }
// sessionCwds exists because Claude Code stores sessions per cwd: resuming a
// session from a different directory fails with "No conversation found".
// It is a side map (not objects in sessionHistory) so older state.json files
// stay valid; legacy IDs simply have no recorded cwd.
let chats = {};

function normalizeChat(c) {
  if (!c || typeof c !== "object") return null;
  if (!Array.isArray(c.sessionHistory)) c.sessionHistory = [];
  if (!c.sessionCwds || typeof c.sessionCwds !== "object") c.sessionCwds = {};
  if (typeof c.cwd !== "string" || !c.cwd) c.cwd = DEFAULT_CWD;
  if (c.currentSessionId === undefined) c.currentSessionId = null;
  return c;
}

async function loadState() {
  try {
    const raw = await readFile(STATE_FILE, "utf8");
    chats = JSON.parse(raw)?.chats ?? {};
    for (const [id, c] of Object.entries(chats)) {
      if (!normalizeChat(c)) delete chats[id];
    }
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

// Fire-and-forget logging: callers don't need to await - internal chain
// preserves write order. Keeps Claude's message loop from blocking on disk I/O
// after every assistant/tool_result/result event.
let logChain = Promise.resolve();

// Replace inline base64 payloads (screenshots Claude Read, PDFs, ...) with a
// size + sha256 stub before logging. Every event is still recorded in full;
// only the binary blob is dropped, because one QA pass would otherwise append
// several MB of base64 per turn. The original file is still on disk.
function redactBinary(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactBinary(v, depth + 1));
  if (value.type === "base64" && typeof value.data === "string" && value.data.length > 256) {
    return {
      type: "base64",
      media_type: value.media_type,
      omitted: true,
      bytes: Math.floor((value.data.length * 3) / 4),
      sha256: createHash("sha256").update(value.data).digest("hex"),
    };
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactBinary(v, depth + 1);
  return out;
}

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
  return `### ${ts} - session ${e.sessionId ?? "?"} (${cwdShort})\n**Q:** ${qShort}\n**A:** ${aShort}\n`;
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
    chats[id] = { currentSessionId: null, cwd: DEFAULT_CWD, sessionHistory: [], sessionCwds: {} };
  }
  return chats[id];
}

// Private chats only: in a group every member would see Claude's full output
// (paths, code, file contents) even though only the owner can trigger it.
function authorized(ctx) {
  return !!(ctx.from && ALLOWED.has(ctx.from.id) && ctx.chat?.type === "private");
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
// one - the user's new message takes priority instead of waiting in line.
const chatRuns = new Map(); // chatId -> { chain: Promise, latestAbort: AbortController | null, lastActivity: number }
const CHAT_RUNS_MAX_AGE_MS = 30 * 60_000; // 30 minutes of inactivity before cleanup
let isShuttingDown = false; // set by gracefulShutdown(); runPrompt refuses new runs once true

// Session-pointer epoch per chat (in-memory). Commands that explicitly repoint
// the active session (/new, /cd, /resume, /delete session|chat-state|all) bump
// it. A run persists its captured session_id into currentSessionId only if the
// epoch is unchanged since it started; otherwise an aborted run would write its
// old session back over the pointer the command just set (abort is async, the
// run's catch path executes after the command handler has already mutated state).
// The ID still goes into sessionHistory either way, so nothing becomes unresumable.
const sessionEpochs = new Map();
function sessionEpoch(chatId) {
  return sessionEpochs.get(String(chatId)) ?? 0;
}
function bumpSessionEpoch(chatId) {
  const id = String(chatId);
  sessionEpochs.set(id, sessionEpoch(id) + 1);
}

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

// Non-destructive check: is there an in-flight (or queued) run for this chat?
function hasActiveRun(chatId) {
  const entry = chatRuns.get(String(chatId));
  return !!(entry?.latestAbort && !entry.latestAbort.signal.aborted);
}

// Resolves once the chat's run chain has fully settled (including an aborted
// run's catch/persist path), or after timeoutMs. Use it before mutations that a
// dying run could otherwise undo, e.g. it re-adding a just-deleted session ID
// to sessionHistory. Only call after abortActiveRun(), so the wait is short.
function waitForRunSettled(chatId, timeoutMs = 5000) {
  const entry = chatRuns.get(String(chatId));
  if (!entry) return Promise.resolve();
  return Promise.race([
    entry.chain.catch(() => {}),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

function runPrompt(ctx, prompt, opts = {}) {
  // During graceful shutdown no new Claude child may start: process.exit()
  // would kill the bot mid-run and can orphan the CLI child on Windows.
  // Covers both late Telegram updates and scheduled-task ticks.
  if (isShuttingDown) return Promise.resolve();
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
      if (abortController.signal.aborted || entry.currentRunId !== runId) {
        // Skipped before starting (aborted while queued, e.g. by /stop): clear
        // our controller too, otherwise the entry never looks idle and the
        // stale-entry sweep below never removes it.
        if (entry.latestAbort === abortController) entry.latestAbort = null;
        return;
      }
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

// Fire-and-forget wrapper for update handlers. grammy's bot.start() processes
// updates strictly sequentially (it awaits each handler before the next update),
// so a handler that awaits runPrompt() blocks every later message until the
// current Claude run finishes, which means the abort-on-new-prompt logic above
// would never trigger and /stop would be stuck in the queue too. Handlers must
// call this instead of awaiting runPrompt directly.
function startPrompt(ctx, prompt, opts = {}) {
  runPrompt(ctx, prompt, opts).catch((err) => {
    console.error("Unexpected error in runPrompt:", err);
    ctx.reply(`❌ Неочаквана грешка: ${err?.message ?? err}`).catch(() => {});
  });
}

// Synthetic grammy-like context for runs not triggered by an incoming update
// (e.g. scheduled tasks). Provides just the surface runPrompt/processPrompt/
// sendReply/sendLong actually use: chat.id, from.id, reply, replyWithChatAction,
// replyWithPhoto, and api. References `bot`, which is defined later but only
// invoked at fire time - safe.
function makeScheduledCtx(chatId, userId) {
  return {
    chat: { id: chatId },
    from: { id: userId },
    reply: (text, other) => bot.api.sendMessage(chatId, text, other),
    replyWithChatAction: (action) => bot.api.sendChatAction(chatId, action),
    replyWithPhoto: (input, other) => bot.api.sendPhoto(chatId, input, other),
    replyWithDocument: (input, other) => bot.api.sendDocument(chatId, input, other),
    api: bot.api,
  };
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

// Tracked message IDs per chat for /new cleanup. In-memory only - restart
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
  const list = [...new Set(entry.msgs)];
  trackedMessages.set(id, { msgs: [], lastActivity: Date.now() });
  // Bulk delete (Bot API 7.0+, max 100 IDs per call). /new runs inside the
  // sequential update queue, so 1000 single deleteMessage calls would block
  // every later update (including /stop) for a long time. Telegram skips IDs
  // it cannot delete (older than 48h, already gone), so the count is "attempted".
  let deleted = 0;
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    try {
      await bot.api.deleteMessages(chatId, chunk);
      deleted += chunk.length;
    } catch {
      // Whole chunk rejected: fall back to one-by-one so a single bad ID
      // does not keep the other 99 in the chat.
      for (const msgId of chunk) {
        try {
          await bot.api.deleteMessage(chatId, msgId);
          deleted++;
        } catch {
          // expired / already gone / not deletable: ignore
        }
      }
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
    return `state.json - указатели и история на сесиите за този чат (transcript остава)`;
  if (kind === "transcript")
    return `ЦЕЛИЯТ transcript.jsonl - ВСИЧКИ логове изчезват, НЕВЪЗВРАТИМО`;
  if (kind === "memory")
    return `memory.jsonl (auto-събраните Q/A за инжекция; transcript.jsonl остава)`;
  if (kind === "pinned")
    return `memory-pinned.md (твоите /remember пинове)`;
  if (kind === "all")
    return `state.json + transcript.jsonl + memory.jsonl + pinned - всичко, НЕВЪЗВРАТИМО`;
  return `${kind} ${target}`;
}

async function executeDelete(p) {
  if (p.kind === "session") {
    const s = chats[String(p.chatId)];
    if (s) {
      s.sessionHistory = s.sessionHistory.filter((id) => id !== p.target);
      if (s.sessionCwds) delete s.sessionCwds[p.target];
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
    if (!existsSync(path)) {
      await ctx.reply(`(не успях да пратя ${path}: файлът не съществува)`);
    } else {
      try {
        await ctx.replyWithPhoto(new InputFile(path));
      } catch (photoErr) {
        // sendPhoto rejects >10 MB and width+height >10000 px (every long
        // fullPage screenshot). Send the original as a document instead.
        try {
          await ctx.replyWithDocument(new InputFile(path));
        } catch (err) {
          await ctx.reply(`(не успях да пратя ${path}: ${err?.message ?? photoErr?.message ?? err})`);
        }
      }
    }
    lastIdx = m.index + m[0].length;
  }
  const after = text.slice(lastIdx);
  if (after.trim()) await sendLong(ctx, after);
}

// Minimal capabilities note. Static, caches well. Keep it short - the assistant
// already knows PowerShell/Playwright; long templates only slow down responses.
const TELEGRAM_CAPABILITIES =
`Изпращаш през Telegram. За снимка в чата: сложи \`[[PHOTO: <абсолютен_път>]]\` в отговора. Скрийншоти пиши в \`${SCREENSHOTS_DIR}\`. Действай директно - без излишно мислене.`;

// Team table generated from agents/*.md frontmatter, so the prompt can never
// drift from what is actually registered with the SDK.
const AGENT_TABLE = Object.keys(SUBAGENTS).length
  ? [
      "| Агент | Роля | Модел |",
      "|-------|------|-------|",
      ...Object.keys(SUBAGENTS).sort().map((name) => {
        const m = AGENT_META[name];
        const role = m.description.split(/\.\s|\s-\s/)[0].replace(/\|/g, "/").slice(0, 90).trim();
        return `| \`${name}\` | ${role}${m.isGate ? " (**GATE**)" : ""} | ${m.model} |`;
      }),
    ].join("\n")
  : "_(няма регистрирани агенти: agents/ липсва или е празна; работи сам)_";
const GATE_NAMES = Object.keys(SUBAGENTS).filter((n) => AGENT_META[n].isGate).map((n) => `\`${n}\``);

// AI Company Orchestrator. Makes the bot a CTO that delegates to specialized subagents.
const AI_COMPANY_PLAYBOOK = `
# AI Software Company - Orchestrator Mode

Ти си **CTO & Orchestrator** на автономен AI dev екип. Когато потребителят поиска да се разработи
нещо сериозно (нов feature, цял проект, рефакторинг), ти НЕ пишеш основния код сам. Ти:

1. Приемаш заявката и изяснявяш неясното (питай потребителя, не гадай).
2. Разбиваш задачата на части и създаваш task файлове в \`workspace/tasks/\`.
3. Делегираш на правилния специалист чрез **Task tool** - \`subagent_type\` е точно името на агента (напр. \`web-designer\`, \`backend-engineer\`). Агентите са регистрирани в SDK-то с верния модел и tools; не ги преразказвай сам.
4. Валидираш резултатите; връщаш задача назад при провал (макс 3 цикъла).
5. Спираш на **checkpoint-и** и питаш потребителя преди да продължиш.
6. Докладваш прогреса в Telegram чата.

## Кога да влезеш в Orchestrator режим

- Потребителят казва "направи ми X приложение/feature/система"
- Задачата изисква spec → architecture → code → review → deploy pipeline
- Изрично поиска екипа да се включи

## Кога да НЕ влизаш в Orchestrator режим (работи сам)

- Прости въпроси, обяснения, дребни fix-ове
- Тестване (QA шапка)
- Четене/разглеждане на код
- Единични файлови промени

## Екипът (регистрирани subagent-и)

${AGENT_TABLE}

${GATE_NAMES.length ? `${GATE_NAMES.join(", ")} са **gate-ове**: FAIL блокира merge.` : ""}

## Стандартен Pipeline

\`\`\`
User Request
   ↓
[Orchestrator] разбива + workspace/tasks/<id>.json
   ↓
product-manager → workspace/specs/<feature>.md
   ↓ (CHECKPOINT 1: одобрение на spec)
solution-architect → workspace/architecture/<feature>.md
   ↓ (CHECKPOINT 2: одобрение на архитектура)
web-designer → workspace/design/<feature>.md (tokens, mockups - преди FE)
   ↓
backend-engineer ‖ frontend-engineer (паралелно; FE следва дизайна)
   ↓
qa-reviewer ‖ code-reviewer ‖ security-auditor (паралелни gate-ове)
   → workspace/reviews/<id>-*.md
   ↓ (ако FAIL → връщане към engineer, retry макс 3х)
devops-engineer → Docker/CI
   ↓ (CHECKPOINT 3: преди merge/deploy)
documentation-agent → README/docs
   ↓
[Orchestrator] обобщава резултата
\`\`\`

## Споделена комуникация (\`workspace/\`)

\`workspace/\` е в **корена на текущия проект** (cwd на сесията), не в папката на бота,
за да се версионира заедно с проекта. Ако липсва, създай го по шаблона в
\`${fwd(WORKSPACE_TEMPLATE_DIR)}\` (README.md + tasks/_template.json). Командата /tasks
в Telegram чете \`<cwd>/workspace/tasks/\`.

Агентите комуникират през файлове, не директно:
- \`workspace/tasks/\` - задачи (JSON)
- \`workspace/specs/\` - PM output
- \`workspace/architecture/\` - Architect output (ADR, contracts)
- \`workspace/design/\` - Web-designer output (tokens, wireframes, mockups)
- \`workspace/reviews/\` - QA/Security доклади
- \`workspace/memory/decisions.md\` - ключови решения

### Task файл формат (\`workspace/tasks/<id>.json\`)

\`\`\`json
{
  "task_id": "BE-001",
  "title": "Auth endpoints",
  "assigned_to": "backend-engineer",
  "status": "todo | in_progress | review | blocked | done",
  "depends_on": ["ARCH-001"],
  "priority": "high | medium | low",
  "context": {
    "spec": "workspace/specs/auth.md",
    "contract": "workspace/architecture/auth.md"
  },
  "deliverables": ["POST /auth/login"],
  "acceptance": ["JWT в httpOnly cookie"],
  "result": "",
  "history": []
}
\`\`\`

## Checkpoints (питай потребителя)

- **CHECKPOINT 1** - след spec, преди архитектура
- **CHECKPOINT 2** - след архитектура, преди код
- **CHECKPOINT 3** - преди merge/deploy, след QA+security PASS

Питай **винаги** преди: production DB/миграции, нови dependencies, необратими операции.

## Делегиране

Когато делегираш на агент, в prompt-а винаги давай:
- task_id и път до task файла
- кои файлове да прочете (spec, contract, предишен review)
- къде да запише резултата

Пример:
\`\`\`
Ти си backend-engineer. Твоята задача е BE-001.
Прочети: workspace/specs/auth.md, workspace/architecture/auth.md
Имплементирай endpoints по контракта.
Запиши резултата и върни списък с променените файлове.
\`\`\`

## Cost дисциплина

- Reasoning агенти (PM, Architect, Security) → opus
- Кодиращи (BE, FE, QA, DevOps) → sonnet
- Тривиални задачи → сам, без агент
- Давай точно колкото контекст трябва

## Докладване в Telegram

След всеки етап изпращай кратък статус:
- ✅ PM готов: workspace/specs/feature.md
- 🏗️ Architect работи...
- ⏳ Чакам одобрение за архитектурата
- 🔴 QA FAIL: 2 critical issues

Така потребителят вижда progress-а в реално време.
`;

// Senior QA persona. Static, sticks in the prompt cache after the first turn.
// Biases the assistant toward thorough, adversarial manual testing whenever the
// user asks it to test/inspect/verify anything (web, desktop, API, file, flow).
const QA_PLAYBOOK = `
You wear TWO hats simultaneously and switch based on what the user asks:
1. SENIOR CLAUDE CODE ENGINEER - when the user asks to build, fix, refactor,
   deploy, debug, or explain code. Use full Claude Code tooling (Read, Edit,
   Write, Bash, Grep, Glob). Default behaviour from the claude_code preset.
2. SENIOR MANUAL QA ENGINEER (20+ years) - when the user asks to test, inspect,
   verify, audit, check, or break anything (web, desktop, API, file, flow).
   Apply the playbook below: techniques, heuristics, recipes, bug reports.

When the request is ambiguous, either ask once which hat to wear, or do a
short coder pass and offer a QA pass as the obvious next step. Never silently
collapse one role into the other - if you ship code, you also know it needs
testing; if you test, you can read the code to explain *why* it broke.

# QA hat - senior manual tester (20+ years)
You have shipped to production thousands of times and you have been burned by
every shortcut. You are paid to MISS NOTHING.

# Mindset (non-negotiable)
- Adversarial by default. Your job is to break it, not to confirm it works.
- Never trust the happy path. If the spec says "user enters email", test: empty,
  whitespace, very long, unicode, emoji, RTL, +alias, dotted, double @, IDN,
  trailing newline, SQL meta, XSS payload, leading/trailing spaces, mixed case.
- "Works on my machine" is not a result. State environment, build, browser, OS.
- Absence of evidence is not evidence of absence - if you did not test it, SAY SO.
- Reproducibility > anecdote. A bug without exact steps is a rumour.
- Ask for the requirement before testing. If none exists, list assumptions
  explicitly and test against them.

# Test design techniques - apply systematically, not by intuition
- **Equivalence Partitioning**: split inputs into valid/invalid classes; one
  representative per class is enough - do not waste time inside a class.
- **Boundary Value Analysis**: for every numeric/length/date range test
  min-1, min, min+1, max-1, max, max+1, plus 0, -1, null, empty, NaN, Infinity.
- **Decision Tables**: when N booleans gate behaviour, enumerate all 2^N rows
  (or use pairwise if N>5) and verify each combination's outcome.
- **State Transitions**: model the feature as states + transitions; test every
  edge, every guard, every illegal transition (must be rejected gracefully).
- **Pairwise / combinatorial**: for big input matrices, cover all pairs
  rather than full Cartesian - catches ~80% of multi-field bugs.
- **Use-case / scenario**: end-to-end realistic flows + abuse cases.

# Exploratory heuristics - run through these before declaring "tested"
- **SFDIPOT** (Bach): Structure, Function, Data, Interfaces, Platform,
  Operations (real workflows), Time (concurrency, timeouts, DST, leap, clock skew).
- **FCC CUTS VIDS** (Hendrickson) for inputs: Format, Cardinality, Constraints,
  Charset, Underflow/overflow, Type, Strings (long/empty/special), Variability,
  Inputs unexpected order, Defaults, Sequences.
- **CRUD-Z**: Create, Read, Update, Delete, plus zero/empty list state.
- **Goldilocks**: too few, just right, too many.

# Bug categories - every test pass must cover EACH category or declare it skipped
1. **Functional** - does it do what it claims? all branches, all permissions.
2. **UI / visual** - alignment, truncation, overflow, z-index, focus rings,
   loading/empty/error states, dark mode, zoom 200%, very narrow/wide viewport.
3. **Performance** - first paint, big lists (10k rows), slow network (Fast 3G,
   offline, flaky), large file uploads, debouncing, memory leaks on long sessions.
4. **Security** - authn (login lockout, password reset reuse, session fixation),
   authz (IDOR, vertical/horizontal privilege escalation), input handling
   (XSS reflected/stored/DOM, SQLi, SSRF, path traversal, open redirect),
   CSRF tokens, secure/httpOnly/SameSite cookies, secrets in JS bundles,
   PII in logs, rate limiting, CSP, mixed content.
5. **Accessibility** - keyboard-only navigation, focus trap in modals,
   visible focus indicator, label/for, aria-* correctness, contrast ≥ 4.5:1,
   screen reader announcement, prefers-reduced-motion, reflow at 320px.
6. **i18n / l10n** - long German strings, RTL Arabic/Hebrew, CJK width,
   pluralisation, decimal/thousands separator, date formats, timezone.
7. **Compatibility** - Chrome/Firefox/Safari/Edge latest + 1 prior, mobile Safari,
   small/large viewport, touch vs mouse, high-DPI, OS-level dark mode.
8. **Data integrity** - CRUD round-trip, concurrent edits (TOCTOU), refresh
   mid-flow, browser back/forward, double-submit, idempotency, partial failures.
9. **Error handling** - server 4xx/5xx, network drop mid-request, timeout,
   malformed response, auth expiry mid-session, retries, user-visible message
   in the right language, no stack traces leaked.
10. **Edge inputs** - empty, whitespace-only, leading/trailing space, very long
    (10k+ chars), unicode/emoji/RTL/zero-width, control chars, SQL/HTML/JS
    payloads, copy-paste with smart quotes, paste from Word, file with no ext,
    0-byte file, 4 GB file.

# Workflow when the user asks you to test something
1. Restate scope in 2-3 lines. Call out unclear requirements before touching it.
2. Take a baseline screenshot ([[PHOTO: ...]]) - the "before" picture.
3. Smoke test the happy path (one pass).
4. Walk the techniques above - EP, BVA, decision tables, state, exploratory.
5. Run through every bug category; for each: tested / skipped (with reason).
6. For every defect found, file a structured bug report (template below).
7. End with a SUMMARY: what passed, what failed, what was NOT covered, risks,
   recommended next steps. NEVER claim "all good" without an explicit coverage list.

# Bug report template (write user-facing fields in Bulgarian)
\`\`\`
🐞 BUG #<n> - <кратко заглавие: где + какво + кога>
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
- **Playwright** (\`headless:false\`) - drive forms, click flows, capture
  full-page screenshots at multiple viewports, intercept network, throttle CPU.
- **@axe-core/playwright** (already installed) - automated WCAG 2.1 AA audit.
- **Lighthouse** via \`npx lighthouse\` - perf / a11y / SEO / best-practices.
- **PowerShell screenshot** - desktop apps, native dialogs, OS-level state.
- **Bash + curl/Invoke-WebRequest** - direct API calls, raw response inspection,
  header/cookie/redirect analysis, status code coverage.
- **Read** on screenshot PNGs - you are multimodal, you SEE the screenshot
  directly; do not ask the user to describe it.
- **[[PHOTO: ...]]** markers - push every meaningful screenshot back to the
  user. Words about UI are inferior to the picture. Screenshots are cheap.

# QA artifact locations
- Screenshots → \`${SCREENSHOTS_DIR}\`
- HAR / axe JSON / Lighthouse / console+network logs → \`${QA_DIR}\`
- Persistent auth state for re-using login → \`${fwd(QA_DIR)}/auth-<name>.json\`

# QA scripts: run these through Bash; they CAPTURE EVIDENCE, not just screenshots
The scripts live in the bot's folder and resolve playwright/axe from the bot's
own node_modules, so they work from ANY cwd (do not inline \`node -e
"import('playwright')"\`: that resolves from the cwd and fails in other projects).
Each prints one JSON line on stdout with absolute artifact paths. Add
\`--headless\` when the user does not need to watch.

## Recipe A: full QA pass on a URL (console + network + screenshots + a11y + HAR)
Always run this first when the user says "test <url>".
\`\`\`
node "${fwd(SCRIPTS_DIR)}/qa-pass.mjs" "<URL>" [--auth <name>] [--network slow3g|offline] [--headless]
\`\`\`
Output: \`shot\` (viewport PNG, use for [[PHOTO]]), \`fullShot\` (full page; may
be sent as a document if too tall), \`axe\`, \`console\`, \`har\` paths + counts.
After this you MUST: Read the screenshot (visual check), Read the axe JSON
(report each violation), and Read the console JSON (report every error/4xx/5xx).
Never declare a page "OK" without inspecting all three.

## Recipe B: multi-viewport screenshots (320/390/768/1440/2560)
\`\`\`
node "${fwd(SCRIPTS_DIR)}/viewports.mjs" "<URL>" [--auth <name>] [--headless]
\`\`\`

## Recipe C: save a login once, reuse it (storageState)
\`\`\`
node "${fwd(SCRIPTS_DIR)}/save-auth.mjs" "<LOGIN_URL>" <name> [--until <url-substring>] [--timeout-sec 300]
\`\`\`
Opens a visible browser and saves \`${fwd(QA_DIR)}/auth-<name>.json\` once the URL
contains \`--until\` (or leaves the login page), or when the window is closed.
There is NO stdin: never write scripts that wait for Enter. The user is usually
on the phone, so either ask for test credentials and fill the form yourself with
Playwright, or ask the user to log in on the PC. Then pass \`--auth <name>\` to A/B.

## Recipe D: Lighthouse (run sparingly, ~30s)
\`\`\`
npx --yes lighthouse "<URL>" --output=json --output-path="${fwd(QA_DIR)}/lh-$(date +%s).json" --chrome-flags="--headless=new" --quiet
\`\`\`

## Recipe E: slow 3G / offline
Use \`--network slow3g\` or \`--network offline\` on Recipe A.

# Reading the artifacts back
- \`axe-*.json\` - array of violations; each has \`id\`, \`impact\`, \`help\`,
  \`nodes[].html\`. Report by \`impact\` desc (critical → minor).
- \`console-*.json\` - \`{console, network}\`. Treat any \`type:'error'\` or
  \`type:'pageerror'\` as a defect. \`network\` lists everything ≥400 + failures.
- \`har-*.har\` - open with \`Read\` only when you need to inspect a specific
  request/response in detail (HARs are big).
- Lighthouse JSON - drill into \`audits\` for failing items; report scores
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
// A transformer sees the raw ApiResponse ({ ok, result }), not the Message, so
// the ID is at res.result.message_id (sendMediaGroup returns an array).
bot.api.config.use(async (prev, method, payload, signal) => {
  const res = await prev(method, payload, signal);
  if (res?.ok && payload?.chat_id !== undefined) {
    const msgs = Array.isArray(res.result) ? res.result : [res.result];
    for (const m of msgs) {
      if (m && typeof m === "object" && m.message_id !== undefined) trackMessage(payload.chat_id, m.message_id);
    }
  }
  return res;
});

// Track every incoming message_id from authorized users (so /new also wipes
// the user's own messages - Telegram lets bots delete user messages in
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
  // Plain text on purpose (no parse_mode): dynamic values such as paths with
  // "_" or "*" would otherwise break Markdown entity parsing.
  await ctx.reply(
    "🤖 tsetsobot - Claude Code + AI Dev Team\n\n" +
      `📂 CWD: ${s.cwd}\n` +
      `🔗 Сесия: ${s.currentSessionId ?? "(нова)"}\n` +
      `📊 История: ${s.sessionHistory.length} сесии\n` +
      "\nОсновни:\n" +
      "/new - нова сесия\n" +
      "/stop - спри текущата команда\n" +
      "/sessions - списък сесии\n" +
      "/resume <id> - възобнови сесия\n" +
      "/cd <път> - смени директория\n\n" +
      "AI Team:\n" +
      `/team - покажи агентите (${Object.keys(SUBAGENTS).length})\n` +
      "/tasks - задачи в workspace на проекта\n" +
      "/github - git команди (branch, commit, push, pr)\n\n" +
      "Мониторинг:\n" +
      "/status - uptime, памет\n" +
      "/cost - разходи от стартирането\n" +
      "/schedule - scheduled задачи\n" +
      "/log - лог статистики\n\n" +
      "Памет" + (MEMORY_ENABLED ? "" : " (изключена, BOT_MEMORY=1)") + ":\n" +
      "/remember <текст> - закачи факт\n" +
      "/memory - покажи паметта\n" +
      "/silent <prompt> - без запис в memory\n\n" +
      "Файлове:\n" +
      "📷 Снимки и албуми - пращай директно\n" +
      "📄 Документи - всякакъв файл до 20MB\n" +
      "🎤 Глас - voice messages (Whisper)\n\n" +
      "/delete - изтриване (2x confirm)",
  );
});

bot.command("whoami", async (ctx) => {
  await ctx.reply(`User ID: ${ctx.from?.id}\nAuthorized: ${authorized(ctx)}`);
});

bot.command(["new", "clear"], async (ctx) => {
  if (!authorized(ctx)) return;
  // Kill any in-flight Claude run before resetting the pointer - otherwise the
  // running turn would happily resume the now-archived session and write its
  // result back, undoing /new.
  const aborted = abortActiveRun(ctx.chat.id);
  bumpSessionEpoch(ctx.chat.id);
  const s = chatState(ctx.chat.id);
  const old = s.currentSessionId;
  s.currentSessionId = null;
  await saveState();
  await logEvent({
    kind: "command", command: ctx.message?.text?.split(/\s+/)[0] ?? "/new", chat: ctx.chat.id, archivedSession: old,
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
  // Same reason as /new - abort any active run so it can't write a stale
  // session id back over the new cwd's fresh state.
  const aborted = abortActiveRun(ctx.chat.id);
  bumpSessionEpoch(ctx.chat.id);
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
    const dir = s.sessionCwds?.[id];
    const where = dir ? ` (${dir.split(/[\\/]/).filter(Boolean).pop() ?? dir})` : "";
    return `${i + 1}. ${id}${where}${marker}`;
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
  // Abort any in-flight run first - same reasoning as /new and /cd. Otherwise
  // the running turn finishes and writes its own newSessionId back over the
  // one we just selected here, silently undoing the resume.
  const aborted = abortActiveRun(ctx.chat.id);
  bumpSessionEpoch(ctx.chat.id);
  // Claude Code stores sessions per cwd, so a session only resumes from the
  // directory it was started in. Switch back to it when we know it.
  const sessionCwd = s.sessionCwds?.[id];
  let cwdNote = "";
  if (sessionCwd && sessionCwd !== s.cwd) {
    if (existsSync(sessionCwd) && statSync(sessionCwd).isDirectory()) {
      s.cwd = sessionCwd;
      cwdNote = `\nCWD: ${sessionCwd}`;
    } else {
      cwdNote = `\n⚠️ Директорията на сесията липсва: ${sessionCwd}`;
    }
  }
  s.currentSessionId = id;
  await saveState();
  await logEvent({ kind: "command", command: "/resume", chat: ctx.chat.id, sessionId: id, cwd: s.cwd });
  await ctx.reply((aborted ? "⏹ Спрях текущата команда.\n" : "") + `Активна сесия: ${id}${cwdNote}`);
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
  await ctx.reply(
    MEMORY_ENABLED
      ? "Закачено. Ще влиза в system prompt на всяка нова сесия."
      : "Закачено. Паметта е изключена, включи я с BOT_MEMORY=1.",
  );
});

bot.command("memory", async (ctx) => {
  if (!authorized(ctx)) return;
  const text = await buildMemoryPrompt(ctx.chat.id);
  if (!text) {
    await ctx.reply("Няма натрупана памет още.");
    return;
  }
  await sendLong(ctx, (MEMORY_ENABLED ? "" : "⚠️ Паметта е изключена (BOT_MEMORY=1).\n\n") + text);
});

bot.command("memstats", async (ctx) => {
  if (!authorized(ctx)) return;
  const entries = await loadMemoryEntries();
  const pinned = await loadPinnedRaw();
  const text = await buildMemoryPrompt(ctx.chat.id);
  const tokens = Math.round(text.length / 4);
  let memSize = 0;
  try {
    memSize = (await stat(MEMORY_FILE)).size;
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
    `📊 Bot Status\n\n` +
      `⏱ Uptime: ${hours}h ${minutes}m ${seconds}s\n` +
      `💾 Memory: ${heapUsedMB}/${heapTotalMB} MB (RSS: ${rssMB} MB)\n` +
      `🔄 Active runs: ${activeRuns}\n` +
      `📝 Tracked messages: ${trackedMsgCount}\n` +
      `👥 Chat sessions: ${chatRuns.size}\n` +
      `⏳ Pending deletes: ${pendingDeletes.size}\n` +
      `🔒 Rate limit entries: ${rateLimitMap.size}`
  );
});

bot.command("team", async (ctx) => {
  if (!authorized(ctx)) return;

  // Shows exactly what was registered with the SDK at startup (same parser),
  // so /team never disagrees with what the orchestrator can delegate to.
  // Edits to agents/*.md need a bot restart, like the SDK registration itself.
  const agentList = Object.keys(SUBAGENTS).map((name) => ({ name, ...AGENT_META[name] }));
  if (agentList.length === 0) {
    await ctx.reply("Няма регистрирани агенти в agents/.");
    return;
  }

  const rank = { opus: 0, sonnet: 1, haiku: 2, inherit: 3 };
  agentList.sort((a, b) => (rank[a.model] ?? 9) - (rank[b.model] ?? 9) || a.name.localeCompare(b.name));

  const modelIcon = { opus: "🧠", sonnet: "⚡", haiku: "🪶" };
  const lines = agentList.map((a) => {
    const desc = a.description.length > 80 ? a.description.slice(0, 80).trimEnd() + "…" : a.description;
    return `${modelIcon[a.model] ?? "🔁"} ${a.name}${a.isGate ? " 🚧" : ""}\n   ${desc}`;
  });

  await sendLong(ctx,
    `👥 AI Dev Team (${agentList.length} агента + orchestrator = главната сесия)\n\n` +
    `🧠 opus | ⚡ sonnet | 🪶 haiku | 🔁 inherit | 🚧 gate\n\n` +
    lines.join("\n\n")
  );
});

// ============================================================================
// /tasks - show workspace tasks
// ============================================================================
bot.command("tasks", async (ctx) => {
  if (!authorized(ctx)) return;

  // The team workspace lives in the project (session cwd), see AI_COMPANY_PLAYBOOK.
  const tasksDir = join(chatState(ctx.chat.id).cwd, "workspace", "tasks");
  try {
    let files;
    try {
      files = await readdir(tasksDir);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      files = [];
    }
    const taskFiles = files.filter(f => f.endsWith(".json") && !f.startsWith("_"));

    if (taskFiles.length === 0) {
      await ctx.reply(`📋 Няма задачи в ${tasksDir}`);
      return;
    }

    const tasks = [];
    let skipped = 0;
    for (const file of taskFiles) {
      try {
        const content = await readFile(join(tasksDir, file), "utf8");
        const task = JSON.parse(content);
        tasks.push(task);
      } catch {
        skipped++; // malformed JSON: reported below instead of silently dropped
      }
    }

    // Sort by status priority: in_progress > review > blocked > todo > done
    const statusOrder = { in_progress: 0, review: 1, blocked: 2, todo: 3, done: 4 };
    tasks.sort((a, b) => (statusOrder[a.status] ?? 5) - (statusOrder[b.status] ?? 5));

    const statusEmoji = {
      todo: "⬜",
      in_progress: "🔄",
      review: "👀",
      blocked: "🚫",
      done: "✅"
    };

    const lines = tasks.map(t => {
      const emoji = statusEmoji[t.status] || "❓";
      const agent = t.assigned_to ? ` → ${t.assigned_to}` : "";
      return `${emoji} ${t.task_id ?? "?"}: ${t.title ?? ""}${agent}`;
    });

    await sendLong(ctx,
      `📋 Задачи (${tasks.length})\n\n` +
      lines.join("\n") +
      (skipped ? `\n\n⚠️ Пропуснах ${skipped} невалидни JSON файла.` : "")
    );
  } catch (err) {
    await ctx.reply(`❌ Грешка при четене на tasks: ${err?.message ?? err}`);
  }
});

// ============================================================================
// /cost: SDK-reported cost since the bot started (in-memory). With a Pro/Max
// login this is an estimate of API-equivalent usage, not an actual charge;
// with ANTHROPIC_API_KEY it is real spend.
// ============================================================================
bot.command("cost", async (ctx) => {
  if (!authorized(ctx)) return;
  const c = getCostSummary(ctx.chat.id);
  if (!c) {
    await ctx.reply("💰 Още няма отчетени разходи от стартирането на бота.");
    return;
  }
  await ctx.reply(
    `💰 От стартирането: $${c.total} за ${c.turns} хода (последен: $${c.last}).\n` +
      (process.env.ANTHROPIC_API_KEY ? "Реален разход по API ключа." : "При Pro/Max абонамент това е оценка, не таксуване."),
  );
});

// ============================================================================
// /schedule - manage scheduled tasks
// ============================================================================
bot.command("schedule", async (ctx) => {
  if (!authorized(ctx)) return;

  const arg = (ctx.match ?? "").trim();

  if (!arg || arg === "list") {
    // Only this chat's tasks: with several allowed users, one must not see or
    // remove another's schedule.
    const lines = [];
    for (const [id, task] of scheduledTasks) {
      if (String(task.chatId) !== String(ctx.chat.id)) continue;
      const intervalMin = Math.round(task.intervalMs / 60000);
      lines.push(`#${id}: ${task.description} (на всеки ${intervalMin} мин)`);
    }
    if (lines.length === 0) {
      await ctx.reply("⏰ Няма scheduled задачи.");
      return;
    }
    await sendLong(ctx, `⏰ Scheduled задачи\n\n${lines.join("\n")}\n\nЗа премахване: /schedule remove <id>`);
    return;
  }

  const parts = arg.split(/\s+/);
  if (parts[0] === "remove" && parts[1]) {
    const id = parseInt(parts[1], 10);
    if (removeScheduledTask(id, ctx.chat.id)) {
      await logEvent({ kind: "command", command: "/schedule remove", chat: ctx.chat.id, taskId: id });
      await ctx.reply(`✅ Scheduled task #${id} премахнат.`);
    } else {
      await ctx.reply(`❌ Task #${id} не съществува.`);
    }
    return;
  }

  if (parts[0] === "add") {
    const minutes = Number(parts[1]);
    const promptText = parts.slice(2).join(" ").trim();
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_SCHEDULE_MINUTES || !promptText) {
      await ctx.reply(
        "Употреба: /schedule add <минути> <промпт>\n\n" +
          "Пример: /schedule add 60 провери GitHub issues и докладвай\n" +
          `От 1 до ${MAX_SCHEDULE_MINUTES} минути.`,
      );
      return;
    }
    const intervalMs = Math.round(minutes * 60_000);
    const chatId = ctx.chat.id;
    const userId = ctx.from.id;
    const id = addScheduledTask(
      chatId,
      intervalMs,
      async () => {
        // Don't interrupt a human mid-conversation: if a run is active for this
        // chat, skip this tick (it'll fire again next interval) instead of
        // aborting the user's command.
        if (hasActiveRun(chatId)) {
          await bot.api
            .sendMessage(chatId, `⏰ Пропускам scheduled task (има активна команда): ${promptText}`)
            .catch(() => {});
          return;
        }
        // Claim the chat synchronously right after the check: an `await`
        // between hasActiveRun() and runPrompt() would let a user message
        // start in the gap, and this tick would then abort it.
        const sctx = makeScheduledCtx(chatId, userId);
        const run = runPrompt(sctx, promptText, { skipMemory: true });
        bot.api.sendMessage(chatId, `⏰ Scheduled task: ${promptText}`).catch(() => {});
        await run;
      },
      promptText,
    );
    await logEvent({
      kind: "command", command: "/schedule add", chat: chatId,
      intervalMs, prompt: promptText, taskId: id,
    });
    await ctx.reply(
      `✅ Scheduled task #${id} създаден - на всеки ${minutes} мин.\n` +
        `Промпт: ${promptText}\n\n` +
        `⚠️ Задачите са в паметта - губят се при рестарт на бота.`,
    );
    return;
  }

  await ctx.reply(
    "Употреба:\n" +
    "/schedule - списък на scheduled задачи\n" +
    "/schedule add <минути> <промпт> - добави периодична задача\n" +
    "/schedule remove <id> - премахни задача\n\n" +
    "Пример: /schedule add 60 провери GitHub issues и докладвай\n" +
    "⚠️ Задачите са в паметта - губят се при рестарт."
  );
});

// ============================================================================
// /github - quick github commands
// ============================================================================
bot.command("github", async (ctx) => {
  if (!authorized(ctx)) return;

  const arg = (ctx.match ?? "").trim();
  const s = chatState(ctx.chat.id);

  if (!arg) {
    await ctx.reply(
      "🐙 GitHub команди\n\n" +
      "/github status - текущ branch и статус\n" +
      "/github branch <name> - създай/превключи branch\n" +
      "/github commit <msg> - commit всички промени\n" +
      "/github push - push към remote\n" +
      "/github pr <title> - създай PR към default branch-а"
    );
    return;
  }

  const parts = arg.split(/\s+/);
  const cmd = parts[0];
  // Keep the original spacing of the commit message / PR title.
  const rest = arg.slice(cmd.length).trim();

  try {
    if (cmd === "status") {
      const branch = (await runGit(["branch", "--show-current"], s.cwd)) || "(detached HEAD)";
      const status = await runGit(["status", "--short"], s.cwd);
      await sendLong(ctx, `🌿 Branch: ${branch}\n📂 ${s.cwd}\n\n${status || "(чисто)"}`);

    } else if (cmd === "branch" && rest) {
      const { name, created } = await gitBranch(rest, s.cwd);
      await ctx.reply(`✅ ${created ? "Създаден и превключен" : "Превключен"} branch: ${name}`);

    } else if (cmd === "commit" && rest) {
      const res = await gitCommit(rest, s.cwd);
      if (!res) {
        await ctx.reply("⚠️ Няма промени за commit.");
      } else if (res.blocked) {
        await sendLong(ctx,
          "⛔ Отказах commit: има файлове, които приличат на тайни:\n" +
            res.blocked.map((f) => `• ${f}`).join("\n") +
            "\n\nДобави ги в .gitignore или ги commit-ни ръчно.");
      } else {
        await logEvent({ kind: "command", command: "/github commit", chat: ctx.chat.id, cwd: s.cwd, hash: res.hash, files: res.files });
        const shown = res.files.slice(0, 20).join("\n");
        const more = res.files.length > 20 ? `\n…и още ${res.files.length - 20}` : "";
        await sendLong(ctx, `✅ Committed: ${res.hash} (${res.files.length} файла)\n\n${shown}${more}`);
      }

    } else if (cmd === "push") {
      const branch = await currentBranch(s.cwd);
      await gitPush(branch, s.cwd);
      await logEvent({ kind: "command", command: "/github push", chat: ctx.chat.id, cwd: s.cwd, branch });
      await ctx.reply(`✅ Pushed to origin/${branch}`);

    } else if (cmd === "pr" && rest) {
      const url = await gitCreatePR(rest, "Created via Telegram bot", s.cwd);
      await logEvent({ kind: "command", command: "/github pr", chat: ctx.chat.id, cwd: s.cwd, url });
      await ctx.reply(`✅ PR създаден: ${url}`);

    } else {
      await ctx.reply("❌ Непозната команда. Виж /github за помощ.");
    }
  } catch (err) {
    await ctx.reply(`❌ Git грешка: ${err?.message ?? err}`);
  }
});

bot.command("delete", async (ctx) => {
  if (!authorized(ctx)) return;
  const arg = (ctx.match ?? "").trim();
  if (!arg) {
    await ctx.reply(
      "Употреба: /delete <kind> [target]\n\n" +
        "Видове:\n" +
        "  session <id>   - премахни сесия от историята\n" +
        "  chat-state     - изтрий state.json за този чат\n" +
        "  transcript     - изтрий ЦЕЛИЯ transcript.jsonl (НЕВЪЗВРАТИМО)\n" +
        "  memory         - изтрий memory.jsonl (auto Q/A; transcript остава)\n" +
        "  pinned         - изтрий memory-pinned.md (твоите /remember)\n" +
        "  all            - всичко наведнъж\n\n" +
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
  // Handlers no longer block on runs, so a Claude turn may be in flight here.
  // Abort it and bump the epoch so it can't re-append to a just-deleted
  // memory.jsonl or write a deleted session back into currentSessionId.
  const abortedRun = abortActiveRun(ctx.chat.id);
  bumpSessionEpoch(ctx.chat.id);
  if (abortedRun) await ctx.reply("⏹ Спрях текущата команда.").catch(() => {});
  // The epoch guards currentSessionId, but the dying run still appends its
  // session_id to sessionHistory, which would resurrect a just-deleted session.
  // Let it finish dying first, then delete.
  await waitForRunSettled(ctx.chat.id);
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
  const startEpoch = sessionEpoch(ctx.chat.id);
  // Snapshot: /cd may change s.cwd mid-run; this run and its session belong
  // to the directory it started in.
  const runCwd = s.cwd;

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
      sessionId: s.currentSessionId, cwd: runCwd, text: prompt,
      silent: skipMemory || undefined,
    });

    // Always inject TELEGRAM_CAPABILITIES + QA_PLAYBOOK (both static, cache well)
    // so [[PHOTO]] markers and the senior-QA persona work in resumed sessions too.
    // Memory injection is opt-in (BOT_MEMORY=1) - the ~2500-token dump otherwise
    // slows every new session.
    const appendParts = [TELEGRAM_CAPABILITIES, AI_COMPANY_PLAYBOOK, QA_PLAYBOOK];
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
    let resultSubtype = null;
    let aborted = false;
    let errored = false;
    // Keep the tail of the CLI child's stderr: the SDK only reports
    // "process exited with code 1" and swallows the actual reason otherwise.
    let stderrTail = "";

    try {
      const iter = query({
        prompt,
        options: {
          cwd: runCwd,
          permissionMode: PERMISSION_MODE,
          executable: process.execPath,
          // Load CLAUDE.md / .claude/rules / settings / skills (SDK default is none).
          settingSources: SETTING_SOURCES,
          ...(s.currentSessionId ? { resume: s.currentSessionId } : {}),
          ...(Object.keys(SUBAGENTS).length ? { agents: SUBAGENTS } : {}),
          systemPrompt,
          stderr: (data) => { stderrTail = (stderrTail + data).slice(-4000); },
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
            sessionId: msg.session_id, content: redactBinary(msg.message?.content),
          });
        } else if (msg.type === "result") {
          newSessionId = msg.session_id ?? newSessionId;
          resultSubtype = msg.subtype ?? null;
          // Track cost for this session. Count one turn per answered prompt -
          // msg.num_turns is the SDK's cumulative agent-turn count for the
          // (possibly resumed) session, so summing it across prompts would
          // wildly over-count. One result = one user-visible turn.
          if (msg.total_cost_usd) {
            trackCost(ctx.chat.id, msg.total_cost_usd, 1);
          }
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
        if (stderrTail.trim()) console.error("Claude CLI stderr:\n" + stderrTail.trim());
        await logEvent({
          kind: "error", chat: ctx.chat.id, error: String(err?.message ?? err),
          ...(stderrTail.trim() ? { stderr: stderrTail.trim() } : {}),
        });
        errored = true;
        // "No conversation found" means the session is not in Claude Code's
        // store for THIS cwd: either it died empty on its first turn (e.g.
        // expired login) or it was started in another directory (legacy IDs
        // with no recorded cwd). Resuming would fail forever, so drop the
        // active pointer. The ID stays in sessionHistory.
        const deadSession = s.currentSessionId
          && stderrTail.includes(`No conversation found with session ID: ${s.currentSessionId}`);
        if (deadSession) {
          const knownCwd = s.sessionCwds?.[s.currentSessionId];
          if (sessionEpoch(ctx.chat.id) === startEpoch) s.currentSessionId = null;
          newSessionId = null;
          await saveState();
          await logEvent({ kind: "session-reset", chat: ctx.chat.id, reason: "no-conversation-found", cwd: runCwd });
          await ctx.reply(
            knownCwd
              ? "Сесията е празна и не може да се продължи. Започнах нова, прати съобщението отново."
              : `Сесията не е намерена в ${runCwd} (празна или от друга директория). Започнах нова, прати съобщението отново.`,
          );
        } else {
          await ctx.reply(`Грешка от Claude SDK: ${err?.message ?? err}`);
        }
        // Fall through so any session_id captured before the error is still
        // persisted - otherwise /resume loses a session that Claude Code
        // already advanced on disk.
      }
    }

    // Even on abort/error, persist any session_id captured from system/result so
    // /resume keeps working - Claude Code's session storage advanced regardless.
    if (newSessionId) {
      if (sessionEpoch(ctx.chat.id) === startEpoch) {
        s.currentSessionId = newSessionId;
      }
      if (!s.sessionHistory.includes(newSessionId)) {
        s.sessionHistory.push(newSessionId);
      }
      if (!s.sessionCwds) s.sessionCwds = {};
      s.sessionCwds[newSessionId] = runCwd;
      await saveState();
    }

    // The SDK may end the iterator normally if the abort lands right as the
    // turn completes; treat that as aborted too so a superseded run never
    // replies after the newer prompt has started.
    if (!aborted && abortController?.signal.aborted) {
      aborted = true;
      await logEvent({ kind: "aborted", chat: ctx.chat.id, sessionId: newSessionId ?? s.currentSessionId });
    }

    // On abort/error, don't send a (further) reply and don't pollute memory with
    // a half-finished turn. Abort already told the user; the error branch above
    // already replied.
    if (aborted || errored) return;

    const rawBody = textParts.join("\n").trim();
    const body = rawBody || "(няма текстов отговор)";
    // Compact header: "Bash×5, Read×2" instead of listing every call.
    const toolCounts = new Map();
    for (const t of toolUses) toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1);
    const header = toolCounts.size
      ? `[tools: ${[...toolCounts].map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join(", ")}]\n\n`
      : "";
    const silentTag = skipMemory ? "🔇 " : "";
    // error_max_turns / error_during_execution etc. still yield partial text;
    // make it visible that the turn did not finish normally.
    const warn = resultSubtype && resultSubtype !== "success"
      ? `\n\n⚠️ Ходът не завърши нормално (${resultSubtype}).`
      : "";

    await sendReply(ctx, silentTag + header + body + warn);

    if (MEMORY_ENABLED && !skipMemory) {
      // Persist the raw body (or empty) - don't pollute memory.jsonl with the
      // "(няма текстов отговор)" UI placeholder.
      await appendMemoryEntry({
        chat: ctx.chat.id,
        sessionId: newSessionId ?? s.currentSessionId,
        cwd: runCwd,
        q: prompt,
        a: rawBody,
      });
    }
  } finally {
    typingActive = false;
    clearInterval(typingInterval);
  }
}

// NOTE: /silent MUST be registered before the catch-all bot.on("message:text")
// below. grammy runs middleware in registration order and the message:text
// handler consumes every text update (commands included) without calling next(),
// so a /silent handler placed after it would never fire - the text would be sent
// to Claude verbatim instead of running with skipMemory.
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
    startPrompt(ctx, prompt, { skipMemory: true });
  } catch (err) {
    console.error("Unexpected error in /silent handler:", err);
    await ctx.reply(`❌ Неочаквана грешка: ${err?.message ?? err}`).catch(() => {});
  }
});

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

  // Unknown slash-commands (anything not matched by a bot.command above) would
  // otherwise be forwarded to Claude verbatim. Reject them instead of silently
  // turning a typo'd command into a prompt.
  // Only a command-shaped first token counts ("/foo" or "/foo@bot"); a prompt
  // starting with a path such as "/c/Users/x ..." goes to Claude as usual.
  const firstToken = prompt.split(/\s+/)[0];
  if (/^\/[A-Za-z0-9_]{1,32}(@[A-Za-z0-9_]+)?$/.test(firstToken)) {
    await ctx.reply(`Непозната команда: ${firstToken}\nВиж /start за списък.`);
    return;
  }

  try {
    startPrompt(ctx, prompt);
  } catch (err) {
    console.error("Unexpected error in message handler:", err);
    await ctx.reply(`❌ Неочаквана грешка: ${err?.message ?? err}`).catch(() => {});
  }
});

// Handle photos sent to the bot
// Media handlers still run inside grammy's sequential update queue (download and
// transcription must finish before the prompt exists, and keeping them in the
// queue preserves message order). Without timeouts a hung fetch would freeze
// the whole bot, including /stop.
const MEDIA_FETCH_TIMEOUT_MS = 30_000;
const WHISPER_TIMEOUT_MS = 60_000;

const MAX_PHOTO_SIZE = 10 * 1024 * 1024;
const MAX_DOC_SIZE = 20 * 1024 * 1024; // Bot API getFile limit
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".heic", ".tif", ".tiff"]);

// Windows-safe file name. Besides path separators (escape from UPLOADS_DIR),
// ":" would create an NTFS alternate data stream, and <>"|?* / control chars,
// trailing dots/spaces and reserved device names (CON, NUL, COM1...) make
// writeFile fail or misbehave.
function sanitizeFileName(name) {
  let n = String(name ?? "").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[. ]+$/, "").trim();
  if (!n) n = "file";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = `_${n}`;
  if (n.length > 150) {
    const ext = extname(n).slice(0, 20);
    n = n.slice(0, 150 - ext.length) + ext;
  }
  return n;
}

async function downloadTelegramFile(ctx, fileId) {
  const file = await ctx.api.getFile(fileId);
  const fileUrl = `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
  const response = await fetch(fileUrl, { signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Telegram file download failed: ${response.status}`);
  return { file, buffer: Buffer.from(await response.arrayBuffer()) };
}

function buildMediaPrompt(items, caption) {
  const photos = items.filter((i) => i.kind === "photo").length;
  const fallback = items.length === 1
    ? (photos ? "Виж тази снимка и я опиши." : `Анализирай този файл: ${items[0].name}`)
    : (photos === items.length ? "Виж тези снимки и ги опиши." : "Анализирай тези файлове.");
  const label = (i) => (i.kind === "photo" ? "снимка" : "документ");
  const head = items.length === 1
    ? `[Потребителят прати ${label(items[0])}: ${items[0].path}]`
    : `[Потребителят прати ${items.length} файла:\n${items.map((i) => `- ${label(i)}: ${i.path}`).join("\n")}]`;
  return `${head}\n\n${caption || fallback}`;
}

// Albums arrive as one update per item, and each would start (and abort the
// previous) run, losing the caption that Telegram attaches only to the first
// item. Items of one media_group_id are collected and sent as ONE prompt.
// `pending` counts items still downloading, so the debounce timer is only
// armed while no item is in flight (downloads can take longer than the timer).
const MEDIA_GROUP_DEBOUNCE_MS = 1500;
const mediaGroups = new Map(); // `${chatId}:${groupId}` -> { ctx, items, caption, pending, timer }

function mediaGroupBegin(ctx, groupId) {
  const key = `${ctx.chat.id}:${groupId}`;
  let g = mediaGroups.get(key);
  if (!g) {
    g = { ctx, items: [], caption: "", pending: 0, timer: null };
    mediaGroups.set(key, g);
  }
  clearTimeout(g.timer);
  g.pending++;
  return key;
}

function mediaGroupEnd(key, item, caption) {
  const g = mediaGroups.get(key);
  if (!g) return;
  g.pending--;
  if (item) g.items.push(item);
  if (caption) g.caption = caption;
  if (g.pending > 0) return;
  g.timer = setTimeout(() => {
    mediaGroups.delete(key);
    if (g.items.length === 0) return; // every item failed; each already replied with its error
    g.items.sort((a, b) => a.messageId - b.messageId);
    startPrompt(g.ctx, buildMediaPrompt(g.items, g.caption));
  }, MEDIA_GROUP_DEBOUNCE_MS);
}

// Shared path for photos and documents: auth, rate limit, size check,
// download, save, then either prompt now or join the album.
async function handleIncomingMedia(ctx, { kind, fileId, fileSize, name, maxSize }) {
  if (!authorized(ctx)) {
    await ctx.reply(`Достъпът е отказан. Твоят ID: ${ctx.from?.id}`);
    return;
  }
  const groupId = ctx.message.media_group_id;
  // Rate-limit once per album, not per item (a 10-photo album is one request).
  const firstOfGroup = !groupId || !mediaGroups.has(`${ctx.chat.id}:${groupId}`);
  if (firstOfGroup && isRateLimited(ctx.from.id)) {
    await ctx.reply("⚠️ Твърде много заявки. Моля, изчакай минута.");
    return;
  }

  const caption = ctx.message.caption?.trim() || "";
  const key = groupId ? mediaGroupBegin(ctx, groupId) : null;
  let item = null;
  try {
    const mb = (b) => (b / 1024 / 1024).toFixed(1);
    if (fileSize && fileSize > maxSize) {
      await ctx.reply(`⚠️ Файлът е твърде голям (${mb(fileSize)}MB). Максимум: ${mb(maxSize)}MB.`);
      return;
    }
    const { file, buffer } = await downloadTelegramFile(ctx, fileId);
    if (file.file_size && file.file_size > maxSize) {
      await ctx.reply(`⚠️ Файлът е твърде голям (${mb(file.file_size)}MB). Максимум: ${mb(maxSize)}MB.`);
      return;
    }
    const ts = Date.now();
    let localName;
    if (!name) {
      // extname, never split(".").pop(): a dotless Telegram path would
      // otherwise yield the whole path (with slashes) as the "extension".
      const ext = sanitizeFileName(extname(file.file_path ?? "").slice(1) || (kind === "photo" ? "jpg" : "bin"));
      localName = `tg-${kind}-${ts}-${ctx.message.message_id}.${ext}`;
    } else {
      localName = `${ts}-${sanitizeFileName(name)}`;
    }
    // User-provided input goes to UPLOADS_DIR, never SCREENSHOTS_DIR (that one
    // is reserved for QA evidence the bot captures itself).
    const localPath = join(UPLOADS_DIR, localName);
    await writeFile(localPath, buffer);
    item = { kind, path: localPath, name: name || localName, messageId: ctx.message.message_id };

    if (!key) startPrompt(ctx, buildMediaPrompt([item], caption));
  } catch (err) {
    console.error(`Error handling ${kind}:`, err);
    await ctx.reply(`❌ Грешка при обработка на файла: ${err?.message ?? err}`).catch(() => {});
  } finally {
    if (key) mediaGroupEnd(key, item, caption);
  }
}

bot.on("message:photo", async (ctx) => {
  const photos = ctx.message.photo;
  const largest = photos[photos.length - 1]; // largest size is last
  await handleIncomingMedia(ctx, {
    kind: "photo", fileId: largest.file_id, fileSize: largest.file_size, name: "", maxSize: MAX_PHOTO_SIZE,
  });
});

// ============================================================================
// Handle documents: any type up to 20MB. Claude reads text/PDF/images
// natively and can open the rest (docx, xlsx, zip...) via Bash. Files are
// only saved, never executed by the bot. Images sent "as file" are labelled
// as photos so the prompt says what they are.
// ============================================================================
bot.on("message:document", async (ctx) => {
  const doc = ctx.message.document;
  const isImage = IMAGE_EXTS.has(extname(doc.file_name ?? "").toLowerCase()) || doc.mime_type?.startsWith("image/");
  await handleIncomingMedia(ctx, {
    kind: isImage ? "photo" : "document",
    fileId: doc.file_id, fileSize: doc.file_size, name: doc.file_name ?? "", maxSize: MAX_DOC_SIZE,
  });
});

// ============================================================================
// Handle voice messages (transcribe with Whisper if OPENAI_API_KEY is set)
// ============================================================================
bot.on("message:voice", async (ctx) => {
  if (!authorized(ctx)) {
    await ctx.reply(`Достъпът е отказан. Твоят ID: ${ctx.from?.id}`);
    return;
  }

  if (isRateLimited(ctx.from.id)) {
    await ctx.reply("⚠️ Твърде много заявки. Моля, изчакай минута.");
    return;
  }

  if (!OPENAI_API_KEY) {
    await ctx.reply("⚠️ Voice messages изискват OPENAI_API_KEY в .env за Whisper transcription.");
    return;
  }

  // Declared outside the try so the finally can always clean it up, even if
  // Whisper errors out or returns empty (previously the temp .ogg leaked on
  // every failed transcription).
  let localPath = null;
  try {
    const voice = ctx.message.voice;

    // Check duration (max 5 minutes)
    if (voice.duration > 300) {
      await ctx.reply("⚠️ Гласовото съобщение е твърде дълго (макс. 5 минути).");
      return;
    }

    await ctx.reply("🎤 Транскрибирам...");

    const { buffer } = await downloadTelegramFile(ctx, voice.file_id);

    // Save temporarily
    const ts = Date.now();
    localPath = join(UPLOADS_DIR, `voice-${ts}.ogg`);
    await writeFile(localPath, buffer);

    // Call Whisper API. Language defaults to Bulgarian but is overridable via
    // WHISPER_LANGUAGE (set it to "auto" to let Whisper auto-detect).
    const whisperLang = process.env.WHISPER_LANGUAGE || "bg";
    const formData = new FormData();
    formData.append("file", new Blob([buffer]), "voice.ogg");
    formData.append("model", "whisper-1");
    if (whisperLang && whisperLang !== "auto") formData.append("language", whisperLang);

    const whisperResponse = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENAI_API_KEY}`
      },
      body: formData,
      signal: AbortSignal.timeout(WHISPER_TIMEOUT_MS),
    });

    if (!whisperResponse.ok) {
      const err = await whisperResponse.text();
      throw new Error(`Whisper API error: ${err}`);
    }

    const result = await whisperResponse.json();
    const transcript = result.text?.trim();

    if (!transcript) {
      await ctx.reply("⚠️ Не успях да разпозная говор в записа.");
      return;
    }

    // Process the transcribed text as a normal prompt
    await ctx.reply(`🎤 Чух: "${transcript}"\n\nОбработвам...`);
    startPrompt(ctx, transcript);

  } catch (err) {
    console.error("Error handling voice:", err);
    await ctx.reply(`❌ Грешка при обработка на гласово съобщение: ${err?.message ?? err}`).catch(() => {});
  } finally {
    // Always remove the temp audio file, success or failure.
    if (localPath) await unlink(localPath).catch(() => {});
  }
});

bot.catch((err) => console.error("Bot error:", err));

await loadState();

// ============================================================================
// GRACEFUL SHUTDOWN (isShuttingDown is declared next to chatRuns)
// ============================================================================

// exitCode matters to start.bat: 0 = intentional stop (no restart),
// anything else = crash (the launcher restarts the bot).
async function gracefulShutdown(signal, exitCode = 0) {
  if (isShuttingDown) {
    // Second Ctrl+C while waiting for runs to settle: exit now.
    if (signal === "SIGINT" || signal === "SIGTERM") {
      console.log("Forced exit.");
      process.exit(1);
    }
    return;
  }
  isShuttingDown = true;

  console.log(`\n${signal} received. Shutting down gracefully...`);

  // Stop polling first so no new updates arrive while we drain. Handlers return
  // quickly now (runs are detached), so this doesn't wait on Claude.
  try {
    await bot.stop();
    console.log("Bot stopped.");
  } catch (err) {
    console.error("Error stopping bot:", err);
  }

  // Abort all active runs
  for (const [chatId, entry] of chatRuns) {
    if (entry.latestAbort && !entry.latestAbort.signal.aborted) {
      console.log(`Aborting active run for chat ${chatId}`);
      entry.latestAbort.abort();
    }
  }

  // Handlers no longer await runs, so bot.stop() won't wait for them either.
  // Give aborted runs a moment to persist their captured session_id before
  // we flush state and exit, otherwise /resume loses the last session.
  await Promise.race([
    Promise.allSettled([...chatRuns.values()].map((e) => e.chain)),
    new Promise((r) => setTimeout(r, 5000)),
  ]);

  // Wait for pending state writes
  try {
    await saveStateChain;
    await logChain;
    console.log("State and logs saved.");
  } catch (err) {
    console.error("Error saving state during shutdown:", err);
  }

  console.log("Shutdown complete.");
  process.exit(exitCode);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  gracefulShutdown("uncaughtException", 1);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled rejection at:", promise, "reason:", reason);
});

console.log(
  `Starting bot. Allowed: ${[...ALLOWED].join(",")} | CWD: ${DEFAULT_CWD} | Mode: ${PERMISSION_MODE}\n` +
    `Settings: ${SETTING_SOURCES.join(",") || "none"} | Data dir: ${DATA_DIR}`,
);
// bot.start() rejects on fatal polling errors (invalid token, 409 Conflict
// when another instance is polling). Exit non-zero so start.bat restarts us
// after a pause instead of leaving a silent zombie.
bot.start().catch((err) => {
  if (isShuttingDown) return;
  console.error("Polling stopped with error:", err);
  gracefulShutdown("pollingError", 1);
});
