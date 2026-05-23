# tsetsobot — Claude Code Telegram Bridge

A Telegram bot that turns Claude Code into a **senior manual QA engineer + senior software engineer** you can chat with from your phone.

Send a message from Telegram → it becomes a prompt to a [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk) session running on your PC with full tool access (`Bash`, `Read`, `Edit`, `Write`, `Grep`, `Playwright`, PowerShell, screenshots) → the assistant works, captures evidence, and replies with text **and inline screenshots** straight into the Telegram chat.

> **Two hats, one bot.** Ask it to *test konishevsoft.com for accessibility issues* and it puts on its 20-year QA tester hat (axe-core audit, Lighthouse, multi-viewport screenshots, structured bug reports). Ask it to *fix the bug in `bot.js` line 421* and it puts on its senior engineer hat (read, edit, run, verify). It switches automatically based on what you ask.

![tsetsobot replying with a structured QA report inside a Telegram chat — a markdown table of working pages with green checkmarks plus a separate problems table with severity levels, all in Bulgarian](demo.png)

---

## Table of contents

- [What it does](#what-it-does)
- [The QA engineer hat](#the-qa-engineer-hat)
- [The software engineer hat](#the-software-engineer-hat)
- [Architecture at a glance](#architecture-at-a-glance)
- [Requirements](#requirements)
- [Installation](#installation)
- [Connecting to Telegram (BotFather)](#connecting-to-telegram-botfather)
- [Connecting to Claude Code](#connecting-to-claude-code)
- [First run](#first-run)
- [Available commands](#available-commands)
- [Usage examples](#usage-examples)
- [How it works internally](#how-it-works-internally)
- [Configuration reference](#configuration-reference)
- [Security model](#security-model)
- [Data layout](#data-layout)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

---

## What it does

- **Remote Claude Code from your phone.** Anywhere you have Telegram, you have a terminal+IDE+browser-driver on your PC.
- **Natural language only — no slash-command zoo.** "виж екрана", "снимай konishevsoft.com на mobile", "натисни бутона Login", "fix the timezone bug in `auth.ts`". The assistant decides which tool to use.
- **Sees and shows.** It takes screenshots (PowerShell `System.Drawing` for desktop, Playwright for web) and pushes them back into the chat as actual photo messages — not just file paths.
- **Two-mode persona.** Senior manual QA engineer when asked to test/audit/break; senior Claude Code engineer when asked to build/fix/refactor. (See the next two sections.)
- **Append-only audit trail.** Every prompt, every assistant message, every tool call, every result is logged to `data/transcript.jsonl`. The bot never rotates or rewrites this file.
- **Per-chat session continuity.** Claude Agent sessions are resumable; the bot tracks session IDs per chat, supports `/sessions` and `/resume`, and aborts the previous run if a new prompt arrives.
- **Hard-locked allow-list.** The bot only responds to a comma-separated list of authorized Telegram user IDs. Everyone else gets *"Достъпът е отказан"*.

## The QA engineer hat

When you ask the bot to **test, inspect, audit, verify, check, or break** something, it switches into a 20-year senior manual tester. Out of the box it knows:

- **Test design techniques** — equivalence partitioning, boundary value analysis, decision tables, state-transition modelling, pairwise/combinatorial.
- **Exploratory heuristics** — SFDIPOT, FCC CUTS VIDS, CRUD-Z, Goldilocks.
- **A 10-category bug taxonomy** — functional, UI/visual, performance, security (XSS/SQLi/IDOR/CSRF/secrets/CSP), accessibility (WCAG 2.1 AA), i18n/l10n, compatibility, data integrity, error handling, edge inputs.
- **Structured bug reports** in Bulgarian (severity, priority, environment, steps, expected/actual, evidence screenshot, regression risk).
- **Five paste-ready Playwright recipes** that capture *evidence*, not just screenshots:

| Recipe | What it produces |
| --- | --- |
| **A — full QA pass on a URL** | full-page screenshot + axe-core a11y violations JSON + console errors + `pageerror` + 4xx/5xx network log + HAR file |
| **B — multi-viewport responsive** | screenshots at 320 / 390 / 768 / 1440 / 2560 px |
| **C — auth state save/reuse** | `storageState` JSON so post-login flows skip re-login each turn |
| **D — Lighthouse** | perf / a11y / SEO / best-practices JSON via `npx lighthouse` |
| **E — slow 3G + offline** | `Network.emulateNetworkConditions` via CDP |

### Example QA prompts

You just type these into the Telegram chat — no slash commands.

```
тествай konishevsoft.com — пълен QA pass, искам accessibility issues, console errors и multi-viewport screenshots
```

```
test login flow on https://app.example.com with these credentials [...] —
walk through 10-bug-category checklist and file structured bug reports
```

```
снимай localhost:5173 на мобилен viewport, прегледай за overflow и contrast issues
```

```
изпълни Lighthouse аудит на konishevsoft.com и обобщи топ 5 perf проблема
```

The bot will run the relevant recipe, write artifacts into `data/qa/` (axe JSON, HAR, Lighthouse JSON, console+network logs) and `data/screenshots/`, then **read those files back**, report violations by impact, push the screenshots into the chat, and end with an explicit coverage list (*tested / skipped / risks*).

## The software engineer hat

When you ask the bot to **build, fix, refactor, deploy, debug, or explain** code, it behaves like Claude Code itself with full tool access:

- Reads files (`Read`), searches (`Grep`, `Glob`), edits (`Edit`, `Write`), runs anything (`Bash` — bash and PowerShell).
- Drives a real Chromium via Playwright with `headless:false` so you can watch on the PC screen.
- Clicks/types on the desktop via PowerShell P/Invoke to `user32.dll` (`SetCursorPos` + `mouse_event`, `WScript.Shell.AppActivate` + `SendKeys`).
- Opens URLs in the default browser via `cmd /c start`.

### Example coding prompts

```
прочети bot.js и обясни как работи append-only memory
```

```
fix the timezone shift bug in services/dates.ts where `new Date(str)` parses
'2026-05-07' as UTC midnight then renders in local tz
```

```
refactor processPrompt() in bot.js — split out the message-loop iteration into
its own function, keep the abort handling intact
```

The two hats are not exclusive — if you ship a feature, the bot knows it also needs testing. If a QA pass finds a bug, the bot can `Read` the source to explain *why* it broke.

---

## Architecture at a glance

```
┌────────────┐   message    ┌───────────────┐   prompt    ┌──────────────────┐
│  Telegram  │ ───────────▶ │   bot.js      │ ──────────▶ │  Claude Agent    │
│   user     │              │  (grammy)     │             │  SDK (`query`)   │
│            │ ◀─────────── │               │ ◀────────── │                  │
└────────────┘  text+photo  └───────┬───────┘  messages   └─────────┬────────┘
                                    │                                │
                                    │ logEvent()                     │ tools
                                    ▼                                ▼
                          data/transcript.jsonl              Bash, Read, Edit,
                          data/state.json                    Write, Playwright,
                          data/memory.jsonl                  PowerShell, ...
                          data/memory-pinned.md
                          data/screenshots/*.png
                          data/qa/*.json|*.har
```

The whole bot is a **single file** — [`bot.js`](bot.js) (~1350 lines). No build step, no transpiler, no framework lock-in. Pure ESM + Node ≥ 20.6 (uses native `--env-file`).

---

## Requirements

| Requirement | Why |
| --- | --- |
| **Windows 10/11** | desktop screenshot + click/type uses PowerShell P/Invoke to `user32.dll`. macOS/Linux work for everything else but those features will fail. |
| **Node.js ≥ 20.6** | native `--env-file` (no `dotenv` dep). |
| **`claude` CLI installed and authenticated** | the Claude Agent SDK shells out to `claude`. Auth is either Pro/Max login or `ANTHROPIC_API_KEY`. |
| **A Telegram account + a bot token from @BotFather** | the only auth boundary into the bot. |
| **(optional) Playwright Chromium** | for any web QA. Installed by `npx playwright install chromium` after `npm install`. |

---

## Installation

```bash
git clone https://github.com/crolvara/tsetsobot.git
cd tsetsobot

npm install
npx playwright install chromium     # optional, but required for Recipes A–E
```

That's it for code. The remaining setup is wiring up Telegram and Claude Code.

---

## Connecting to Telegram (BotFather)

1. **Open [@BotFather](https://t.me/BotFather)** in Telegram and run `/newbot`.
2. Pick a display name and a unique username ending in `bot` (e.g. `my_claude_bridge_bot`).
3. BotFather replies with a token like `1234567890:ABC-DEF...` — **this is your `TELEGRAM_BOT_TOKEN`**.
4. (Recommended) `/setprivacy` → **Disable**. Without this, the bot can't read messages in groups. For private DMs only this doesn't matter.
5. **Find your own Telegram numeric user ID.** Easiest: message [@userinfobot](https://t.me/userinfobot) — it replies with your ID. This is your `TELEGRAM_ALLOWED_USER_IDS`.

> 🔒 **The bot is single-tenant by design.** Only IDs in `TELEGRAM_ALLOWED_USER_IDS` can interact with it. Everyone else gets `"Достъпът е отказан"`. Treat this list as the *only* authentication boundary — anyone on the list has full Claude Code on your machine, with `permissionMode: bypassPermissions` by default.

---

## Connecting to Claude Code

The Claude Agent SDK invokes the `claude` CLI under the hood, so the machine needs the CLI installed and authenticated.

```bash
# Install Claude Code (one-time, system-wide)
npm install -g @anthropic-ai/claude-code

# Authenticate. Two options:
claude                                      # interactive Pro/Max login flow
# — OR —
$env:ANTHROPIC_API_KEY = "sk-ant-..."       # API key (PowerShell)
export ANTHROPIC_API_KEY="sk-ant-..."       # API key (bash)
```

Verify:

```bash
claude --version
```

If `claude` isn't on PATH or isn't logged in, the bot will start but every prompt will fail with an SDK error.

---

## First run

1. Copy the env template:
   ```bash
   cp .env.example .env
   ```
2. Edit `.env` and fill in the four values (see [Configuration reference](#configuration-reference) below):
   ```
   TELEGRAM_BOT_TOKEN=1234567890:ABC-DEF...
   TELEGRAM_ALLOWED_USER_IDS=123456789
   CLAUDE_WORKING_DIR=C:\Users\you\Desktop\some-project
   CLAUDE_PERMISSION_MODE=bypassPermissions
   ```
3. Start the bot:
   ```bash
   npm start
   ```
   On Windows you can double-click `start.bat` instead — it auto-runs `npm install` if `node_modules/` is missing.
4. Open the bot in Telegram, send `/start`. You should get a Bulgarian welcome message listing all commands. If you get *"Достъпът е отказан. Твоят ID: …"*, copy that ID into `TELEGRAM_ALLOWED_USER_IDS` and restart.

There is **no hot-reload** — restart the process after editing `bot.js`.

---

## Available commands

The whole point of this bot is that you don't *need* slash commands — you talk to it. But these admin commands exist for managing sessions, memory, and the kill switch:

| Command | What it does |
| --- | --- |
| `/start` | Show welcome + status (cwd, current session, history count). |
| `/whoami` | Print your Telegram user ID and whether you're authorized. |
| `/new` | Start a fresh Claude session. The previous session ID is **kept** in `/sessions` (resumable), only the active pointer is cleared. Also wipes the visible Telegram chat (within Telegram's 48h delete window). |
| `/stop` | Abort the current Claude run without starting a new session. |
| `/cwd` | Show the current working directory. |
| `/cd <path>` | Change working directory. Relative paths resolve against the chat's current cwd, not the bot process's cwd. |
| `/sessions` | List all session IDs the bot has seen for this chat. |
| `/resume <id>` | Resume a past session by ID. |
| `/log` | Stat `transcript.jsonl` (size + line count). |
| `/status` | Bot uptime, memory usage, active runs, tracked messages, pending deletes. |
| `/silent <prompt>` | Run a prompt without writing it to `memory.jsonl`. `transcript.jsonl` still records it (with a `silent:true` marker). Replies are prefixed with 🔇. |
| `/remember <text>` | Pin a fact to `memory-pinned.md`. Always included in the memory prompt of new sessions (when memory is enabled). |
| `/memory` | Preview exactly what will be injected into the next new session. |
| `/memstats` | Memory size, approximate token cost, cached vs non-cached pricing estimate. |
| `/delete <kind> [target]` | Request a destructive delete. Requires **two** `/confirm <token>` messages within 5 minutes. Kinds: `session <id>`, `chat-state`, `transcript`, `memory`, `pinned`, `all`. |
| `/confirm <token>` | Confirm a pending delete request. |

---

## Usage examples

A few real prompts that exercise the dual persona. None of these are special — just type them as a normal Telegram message.

**QA pass on a public URL:**
```
направи пълен QA pass на konishevsoft.com — accessibility, console errors, multi-viewport
```

**QA pass on a localhost dev server (kept open in another terminal):**
```
http://localhost:5173 — прегледай login flow с тези credentials, провери за XSS в search box-а, и пусни axe аудит
```

**Coding task in the configured `CLAUDE_WORKING_DIR`:**
```
прочети bot.js, намери къде се абортира предишен run, и обясни как се пази session id-то ако abort се случи преди първия system message
```

**Desktop automation:**
```
снимай екрана, опиши какво виждаш, и натисни Start menu бутона
```

**Pinning a fact for future sessions:**
```
/remember винаги използвай Decimal.js за финансови сметки в проектите ми
```

---

## How it works internally

A short tour of the design choices that aren't obvious from reading the code. (For full detail see [`CLAUDE.md`](CLAUDE.md).)

### Single-file architecture
Everything lives in [`bot.js`](bot.js). State, logging, message handlers, the QA persona block, all of it. There's no framework, no plugin system, no hot-reload. Restart to apply changes.

### Per-chat run management with abort-on-new-prompt
Two prompts arriving close together would race on the session pointer. Every prompt goes through `runPrompt(ctx, prompt)`, which:
1. Chains per-chat through a single promise so state writes settle in order.
2. Calls `abort()` on the previous run's `AbortController` if a new prompt arrives, and replies *"⏹ Спрях предишната команда."*.
3. The aborted run's `query()` iterator throws `AbortError`, which is caught separately — **no memory write, no error reply** for aborted turns.

This means rapid-fire prompts don't queue up. The latest message wins.

### Session continuity
The Claude Agent SDK assigns a fresh `session_id` on the first turn. The bot captures it from `system`/`result` messages and passes it back as `options.resume` on the next prompt. Session IDs are also pushed into `sessionHistory`, which powers `/sessions` and `/resume`.

### Append-only audit trail
`data/transcript.jsonl` is the source of truth. Every prompt, assistant text, `tool_use` block (with inputs), `tool_result`, and final `result` (cost, turns, duration) gets a JSON line. The file is **never truncated, rotated, or rewritten** — only `/delete transcript` (with two `/confirm`s) can remove it.

`/new` and `/cd` do *not* delete the previous session — they only null the active pointer. The old session ID stays in `sessionHistory` and is resumable.

### Memory injection (off by default)
When `BOT_MEMORY=1`, the bot composes a markdown context block from:
- `data/memory-pinned.md` (your `/remember` pins, capped at 2000 chars)
- recent Q/A entries from `data/memory.jsonl` (capped at 6000 chars, newest first)
- older entries compressed to one-liners (capped at 2000 chars)

Total cap is **10 000 chars (~2500 tokens)**. Anything past that is acknowledged as *"…и още N по-стари записа в transcript.jsonl"* — never silently dropped. The block is appended via `options.systemPrompt = { type: "preset", preset: "claude_code", append: <text> }` so Claude Code's own system prompt is preserved.

Memory is injected **only when `currentSessionId` is null** (truly new session). Resumed sessions already have full original context — re-injecting would burn tokens for no gain.

### Vision and web — natural language only
The bot deliberately has **no `/see`, `/web`, `/click`, `/type` commands**. Instead the system prompt tells the assistant it can do those things itself with `Bash` + PowerShell + Playwright. The owner explicitly chose this — slash commands duplicated logic the assistant could already drive. The only mediation the bot still does is the `[[PHOTO: <abs_path>]]` marker — the assistant inserts these into its text reply, and `sendReply()` splits the text and emits `replyWithPhoto(InputFile(path))` interleaved with the surrounding text chunks. (The assistant can't push a binary photo into Telegram on its own.)

### Long-running turns
Telegram's typing indicator expires after ~5 s. `processPrompt()` schedules `replyWithChatAction("typing")` every 4 s and clears it in a `finally` block.

### Telegram message size
`sendLong()` chunks at ≤3800 chars (Telegram's hard cap is 4096; the headroom covers `[tools: ...]` and 🔇 prefixes). Splits on the last newline before the limit, and steps the cut back by one if it would land between halves of a UTF-16 surrogate pair (so emoji don't get cut in half).

### Rate limiting
20 requests per user per 60 s sliding window. Cleanup sweep every 5 minutes.

### Graceful shutdown
On `SIGINT`/`SIGTERM`/uncaught exception: aborts all active runs, awaits the state-write and log chains, then `bot.stop()`.

---

## Configuration reference

All config goes into a `.env` file in the project root.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | ✅ | — | From @BotFather. Bot throws on startup if missing. |
| `TELEGRAM_ALLOWED_USER_IDS` | ✅ | — | Comma-separated Telegram numeric IDs. **Throws on startup if empty** — there is no "no auth" mode. |
| `CLAUDE_WORKING_DIR` | ❌ | `process.cwd()` | Default cwd for spawned Claude sessions. Use `/cd` to change at runtime per chat. |
| `CLAUDE_PERMISSION_MODE` | ❌ | `bypassPermissions` | Passed straight to `ClaudeAgentOptions.permissionMode`. **Don't change this to `acceptEdits` or `default`** — the bot has no UX to forward permission prompts back to Telegram, so any tool needing approval will hang. |
| `BOT_MEMORY` | ❌ | unset (off) | Set to `1` to enable cross-conversation memory injection on new sessions (~2500 tokens/turn overhead, slows first response). |

A template is provided in [`.env.example`](.env.example).

---

## Security model

> ⚠️ **This bot effectively gives anyone in `TELEGRAM_ALLOWED_USER_IDS` remote terminal access to your PC, with `permissionMode: bypassPermissions` by default.** Treat any change to authentication or permission gating as security-critical. See [`SECURITY.md`](SECURITY.md).

In short:
- **Single auth boundary**: every handler short-circuits with *"Достъпът е отказан"* if `ctx.from.id` is not in the allow-list. There is no middleware doing this for you — every new handler must replicate the check.
- **Rate-limited**: 20 requests / 60 s per user.
- **Two-step destructive deletes**: `/delete` requires two `/confirm <token>` messages from the same chat within 5 minutes. `pendingDeletes` is in-memory only — a restart kills pending requests, by design.
- **Append-only logging**: every action (including delete requests and confirmations) hits `transcript.jsonl` before execution.

---

## Data layout

Everything the bot writes lives under `data/`. None of it is committed (it's in `.gitignore`).

| Path | Format | Purpose |
| --- | --- | --- |
| `data/state.json` | JSON | Per-chat `{ currentSessionId, cwd, sessionHistory[] }`. Atomically written via tmp+rename. |
| `data/transcript.jsonl` | JSONL | **Append-only audit trail.** Source of truth. Never rotated. |
| `data/memory.jsonl` | JSONL | Append-only Q/A entries (assistant text capped at 800 chars). Derived view over transcript. |
| `data/memory-pinned.md` | markdown | User-curated facts from `/remember`. Always included in memory prompt. |
| `data/screenshots/` | PNG | Desktop + Playwright screenshots. Append-only — never auto-pruned. |
| `data/qa/` | JSON / HAR | axe-core violations, console+network logs, HAR captures, Lighthouse reports, persisted Playwright `storageState` files (`auth-<name>.json`). Append-only. |

If `data/screenshots/` or `data/qa/` grows too large, use `/delete` to manage them — but right now those kinds aren't in `VALID_DELETE_KINDS`, so you'd extend `VALID_DELETE_KINDS`/`describeDelete()`/`executeDelete()` first. (Or just `rm -rf` them while the bot is stopped.)

---

## Troubleshooting

**`TELEGRAM_BOT_TOKEN is missing` on startup.** `.env` not found or var not set. Run from the project root, not a subdirectory.

**`TELEGRAM_ALLOWED_USER_IDS is empty` on startup.** Same — also check for typos (`TELEGAM_…`).

**Bot starts but every prompt fails with an SDK error.** `claude` CLI is not installed or not authenticated. Run `claude --version`, then `claude` to log in or set `ANTHROPIC_API_KEY`.

**`"Достъпът е отказан. Твоят ID: 123456789"`** — copy that ID into `TELEGRAM_ALLOWED_USER_IDS` and restart.

**The bot replies but never sends screenshots.** Playwright Chromium isn't installed. Run `npx playwright install chromium`.

**A long task makes Telegram show "typing…" forever.** Check the bot console — `processPrompt()` clears the typing interval in `finally`, so it should never leak. If it does, file an issue.

**The bot hangs on a tool call without replying.** You probably set `CLAUDE_PERMISSION_MODE` to something other than `bypassPermissions`. The bot has no UX to forward permission prompts back to Telegram. Set it back.

**`/new` doesn't delete old messages from the Telegram chat.** Telegram only allows bots to delete messages within ~48 h, and the tracked-message list is in-memory (lost on restart). This is intentional — `transcript.jsonl` is the audit log, message tracking is just cleanup.

---

## Contributing

PRs welcome. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the project conventions (single-file, no build step, append-only data, the `pendingDeletes` confirmation flow that must not be relaxed, etc.) and read [`CLAUDE.md`](CLAUDE.md) — it's the canonical map of why the design is the way it is.

For security issues, please **don't open a public issue**. See [`SECURITY.md`](SECURITY.md).

---

## License

MIT — see [`LICENSE`](LICENSE).

The Claude Agent SDK and the `claude` CLI are © Anthropic and have their own licenses. This bot is just glue.
