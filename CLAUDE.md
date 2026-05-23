# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Telegram bot that bridges chat messages on a phone to a Claude Code session running on this Windows PC. Authorized Telegram users send a message → it becomes a prompt to the Claude Agent SDK with `permissionMode: "bypassPermissions"` → assistant text and tool-use summary are sent back. The bot effectively gives its owner remote terminal access to Claude Code from anywhere; treat any change to authentication, permission gating, or the allowed-user list as security-critical.

## Run / dev commands

- `npm start` — launches the bot. Internally runs `node --env-file=.env bot.js`, so Node ≥ 20.6 is required (uses native `--env-file`, no `dotenv` dep).
- `start.bat` — Windows launcher; auto-runs `npm install` if `node_modules/` is missing, then `npm start`.
- No tests, no linter, no build step.

There is no hot-reload — restart the process after editing `bot.js`.

## Required environment (`.env`)

- `TELEGRAM_BOT_TOKEN` — from @BotFather. Throws on startup if missing.
- `TELEGRAM_ALLOWED_USER_IDS` — comma-separated Telegram numeric user IDs. Throws if empty. **Every message handler short-circuits with "Достъпът е отказан" if the sender is not in this set** — this is the only auth boundary.
- `CLAUDE_WORKING_DIR` — default `cwd` for spawned Claude sessions. Falls back to `process.cwd()`.
- `CLAUDE_PERMISSION_MODE` — passed straight to `ClaudeAgentOptions.permissionMode`. Defaults to `bypassPermissions` because the bot has no UX to forward permission prompts back to Telegram; switching to `acceptEdits` or `default` will hang on any tool that needs approval.

The Claude Agent SDK uses the `claude` CLI under the hood, so the machine must have `claude` installed and authenticated (Pro/Max login or `ANTHROPIC_API_KEY`).

## Architecture (single file: `bot.js`)

Everything lives in `bot.js`. The structure to keep in mind:

**State model.** A single in-memory object `chats` (keyed by Telegram chat ID, not user ID) mirrors `data/state.json`:
```
{ currentSessionId, cwd, sessionHistory: [sessionId, ...] }
```
`chatState(chatId)` lazily creates an entry. `loadState()` runs once at startup and tolerates a corrupt `state.json` by logging and resetting to empty (the bot must not refuse to start because of a bad state file). `saveState()` does an atomic write to a unique tmp filename (`state.json.<pid>.<counter>.tmp` → `rename`) **and all calls are serialized through a shared promise chain** so concurrent saves can't interleave or clobber a shared tmp file. Never use `writeFile` directly on `STATE_FILE`, never collapse the chain to fire-and-forget, and never reuse a fixed `.tmp` filename.

**Per-chat run management with abort-on-new-prompt.** `processPrompt()` is **not** safe to run concurrently for the same chat: two prompts arriving close together would both observe `currentSessionId === null`, both inject memory, and race on `s.currentSessionId`/`sessionHistory` writes. So every entry point that calls `processPrompt` (currently `bot.on("message:text")` and `bot.command("silent")`) goes through `runPrompt(ctx, prompt, opts?)` instead of calling `processPrompt` directly. Any new handler that invokes `processPrompt` must do the same.

`runPrompt` does two things: (1) it chains per-chat through `chatRuns.get(id).chain` so state writes from one run fully settle before the next starts; (2) when a new prompt arrives while another is in flight or queued, it calls `abort()` on the previous run's `AbortController` and sends `⏹ Спрях предишната команда.` to the chat. The aborted run's `query()` iterator throws `AbortError`, which `processPrompt` catches separately (logged as `kind:"aborted"`, no error reply, **no memory write** — half-finished turns must not pollute `memory.jsonl`). Any `session_id` captured before the abort is still persisted, so `/resume` keeps working and the transcript stays complete. Rapid-fire case (msg2 queued, msg3 arrives before msg2 starts): msg2's controller is already aborted at the top of its `.then()` callback and it skips silently — only msg3 runs. Different chats run independently.

The `abortController` is passed to `query({ options })` — that's the SDK's documented hook for cancellation. Don't try to break out of the `for await` loop manually; the SDK needs the signal to clean up its child process.

**Session continuity.** The Claude Agent SDK assigns a fresh `session_id` on the first turn; we capture it from `system` and `result` messages in the `query()` async iterator and pass it back as `options.resume` on the next prompt. The current session ID is also pushed (deduped) into `sessionHistory`, which is the source of truth for `/sessions` and `/resume`.

**Append-only memory is a hard guarantee.** This is the central invariant of the codebase, requested explicitly by the owner:
- `data/transcript.jsonl` is append-only. Every prompt, every assistant message (text + tool_use blocks with their inputs), every tool_result, every `result` (with cost/turns/duration), every command, and every delete request/execution gets a JSON line via `logEvent()`. **Never truncate, rotate, or rewrite this file.** It is the source of truth.
- `/new` and `/cd` do **not** discard the previous `currentSessionId` — they only null the active pointer. The old ID stays in `sessionHistory` and remains resumable.
- `/new` also wipes the visible Telegram chat by calling `purgeTrackedMessages()`. A grammy API transformer + incoming-message middleware push every `message_id` (bot's outgoing replies *and* the authorized user's own messages) into an in-memory list per chat, capped at `MAX_TRACKED` (1000). On `/new` we snapshot+reset the list and `bot.api.deleteMessage()` each ID, ignoring failures (Telegram only allows bots to delete within ~48h, and only user messages in private chats). The list is **not** persisted — restart loses pending IDs, those messages stay in the chat. This is intentional: deleted-message tracking is ephemeral cleanup, not audit data; `transcript.jsonl` remains the authoritative log.
- The only code path that removes data is `executeDelete()`, and it is only reachable via `/delete <kind> [target]` followed by **two** `/confirm <token>` messages from the same chat within 5 minutes. `pendingDeletes` is intentionally in-memory only — a restart kills pending requests, which is the desired safety property. A periodic sweep (`setInterval` with `.unref()`) GCs expired tokens but is purely opportunistic; the per-call TTL check in `/confirm` is still the source of truth. The token is removed from `pendingDeletes` **before** `await executeDelete(p)` so a stray third confirm during execution can't re-enter. **Do not persist `pendingDeletes`, do not lower the confirmation count, do not move the `pendingDeletes.delete(token)` call back to after `executeDelete`, and do not add code paths that bypass this flow.**
- Valid delete kinds: `session <id>`, `chat-state`, `transcript`, `memory`, `pinned`, `all`. Adding a new one means extending both `VALID_DELETE_KINDS`, `describeDelete()`, and `executeDelete()`.

**Cross-conversation memory.** Two derived files build a context dossier that gets injected into *new* Claude sessions so the assistant remembers prior Telegram conversations:
- `data/memory.jsonl` — append-only Q/A entries written by `appendMemoryEntry()` after every successful turn. Per-entry assistant text is truncated to `MEM_ENTRY_A_CAP` (800 chars); the empty-reply UI placeholder is **not** persisted (memory stores the raw assistant text, possibly empty). This file is a *derived view* over `transcript.jsonl` — never treat it as authoritative; transcript holds the full untruncated history.
- **Memory cache.** `loadMemoryEntries()` caches the parsed array in process memory and re-reads only when `stat(MEMORY_FILE)` (size+mtime) changes. `appendMemoryEntry()` keeps the cache in sync by pushing the new entry and refreshing the cache key. If you add another writer to `MEMORY_FILE`, it **must** either go through `appendMemoryEntry()` or invalidate `memoryCacheKey` after writing — otherwise readers will see stale memory.
- `data/memory-pinned.md` — append-only file written by `/remember <text>`. User-curated facts always included in the injected memory.
- `buildMemoryPrompt(chatId)` composes a markdown block with **hard cap `MEM_TOTAL_CHAR_CAP` (10000 chars ≈ 2500 tokens)**, tiered: pinned (2000) + recent detailed (6000, newest first) + older compressed one-liners (2000). Anything past the older cap is acknowledged as "_…и още N по-стари записа в transcript.jsonl_" — never silently dropped.
- Injection happens **only when `currentSessionId` is null** (truly new session). Resumed sessions (`/resume <id>`) already have full original context — re-injecting would be redundant and would burn tokens. Do not change this without weighing the cost.
- The injection mechanism is `options.systemPrompt = { type: "preset", preset: "claude_code", append: <memText> }`. This is the SDK's idiomatic way to extend Claude Code's default system prompt; do not replace it with a bare string (would lose Claude Code's tool instructions).

**`/silent <prompt>` skips memory write but not audit.** Both `bot.on("message:text")` and `bot.command("silent")` route through `processPrompt(ctx, prompt, { skipMemory })`. The flag only suppresses `appendMemoryEntry()` — `logEvent()` still records the prompt with a `silent: true` marker so the transcript audit trail stays complete. Replies in silent mode are prefixed with 🔇 in Telegram. Use this for meta-admin tasks (CLAUDE.md edits, one-off curiosity) that would pollute the rolling memory.

**Vision, web & input — natural-language, no slash commands.** The bot deliberately has *no* `/see`/`/web`/`/open`/`/click`/`/type` commands. Instead the assistant is told, every turn, that it can:
- Take a desktop screenshot via `Bash` + PowerShell+`System.Drawing` and save into `data/screenshots/`.
- Take a webpage screenshot via `Bash` running a one-liner `node -e "import('playwright')…"` (Chromium is pre-installed via `npx playwright install chromium`).
- **Drive a webpage** (click / fill / press / navigate) via Playwright with `headless:false` so the user can watch.
- Open a URL in the user's default browser via `Bash` `cmd /c start "" <url>`.
- **Click anywhere on the desktop** via PowerShell P/Invoke to `user32.dll` (`SetCursorPos` + `mouse_event`). Flag pairs: `2/4` = left down/up, `8/16` = right down/up. Coordinates come from screenshot+Read+visual identification — there is no OCR helper.
- **Type on the desktop** via PowerShell `WScript.Shell.AppActivate(<title-substring>)` to focus + `[System.Windows.Forms.SendKeys]::SendWait('...')`. SendKeys is ASCII-shortcut friendly but unreliable for Unicode/Cyrillic; for those, the assistant falls back to clipboard-paste (`Set-Clipboard` + Ctrl+V).
- **Send a photo into the Telegram chat** by inserting `[[PHOTO: <absolute_path>]]` markers anywhere in the textual reply.

Mechanics: `processPrompt()` always builds `systemPrompt = { type:"preset", preset:"claude_code", append: [TELEGRAM_CAPABILITIES, QA_PLAYBOOK].join("\n\n") + memory? }`. Both blocks are **static** template literals — interpolated **once at module load** (paths to `SCREENSHOTS_DIR`/`QA_DIR` are baked in, not re-evaluated per turn) — so they cache well after the first use. `TELEGRAM_CAPABILITIES` is the minimal `[[PHOTO]]` marker note; `QA_PLAYBOOK` is the senior-QA persona block (see "QA persona" section below). Memory is appended only for fresh sessions (resumed sessions already have full context).

Why PowerShell P/Invoke over `nut.js`/`robotjs`. The native-binding alternatives need MSVC build tools and break on Node major upgrades. PowerShell + `user32.dll` is zero-install, ships with every Windows, and the templates are robust enough for the bot's interactive use. If a future need demands sub-pixel accuracy, multi-monitor coordinates, or proper Unicode keyboard input, that's the moment to consider a native lib — not before.

Output side: `sendReply()` replaces `sendLong()` for the assistant's reply. It scans for `\[\[PHOTO:\s*([^\]\r\n]+?)\]\]`, splits the text at each marker, and emits `replyWithPhoto(InputFile(path))` interleaved with the surrounding text chunks (still chunked by `sendLong` for the textual parts). Failure to send a photo (bad path, oversize, etc.) is reported as `(не успях да пратя <path>: <err>)` and the rest of the message continues.

**Why this design over slash commands.** The owner explicitly chose natural language — "просто кажи му какво искаш". Slash commands duplicated logic the assistant could already drive itself via `Bash` + `Read`. The marker convention is the one piece the bot still has to mediate, because the assistant cannot push a binary photo into Telegram on its own.

Screenshots accumulate in `data/screenshots/` indefinitely. Same append-only philosophy as `transcript.jsonl` — don't auto-prune. If size becomes a problem, add a `screenshots` kind explicitly to `VALID_DELETE_KINDS`/`describeDelete()`/`executeDelete()`.

**QA persona — senior manual tester always layered on.** `QA_PLAYBOOK` is a ~7000-char static block (~1700 tokens) appended to the system prompt of every turn alongside `TELEGRAM_CAPABILITIES`. It encodes a 20-year senior QA tester: adversarial mindset, four test-design techniques (EP, BVA, decision tables, state transitions, pairwise), exploratory heuristics (SFDIPOT, FCC CUTS VIDS, CRUD-Z), a 10-category bug taxonomy (functional / UI / perf / security / a11y / i18n / compat / data / errors / edge inputs), a structured Bulgarian bug-report template, and **five paste-ready Playwright recipes** that produce evidence (not just screenshots):
- **Recipe A (full QA pass on a URL)** — single `node -e` that captures console errors + `pageerror` + `requestfailed` + 4xx/5xx responses + full-page screenshot + axe-core a11y audit + HAR network log, all written into `QA_DIR`/`SCREENSHOTS_DIR` with a shared timestamp. The model is then expected to `Read` the three JSON artifacts and report violations by impact.
- **Recipe B** — multi-viewport responsive screenshots (320/390/768/1440/2560).
- **Recipe C** — `storageState` auth-state save/reuse so post-login flows skip re-login each turn.
- **Recipe D** — `npx --yes lighthouse` for perf/a11y/SEO/best-practices JSON. No local install (slow first run, ~30s).
- **Recipe E** — slow 3G + offline simulation via CDP (`Network.emulateNetworkConditions`).

The recipes are interpolated with forward-slash paths via `QA_DIR.replace(/\\/g, "/")` for Node `import()` compatibility on Windows. Don't switch to backslashes.

`@axe-core/playwright` is a **devDependency** (not bundled at runtime, but the bot's child Bash invocations resolve it from the project's `node_modules/`). If you remove it, Recipe A will fail silently — keep it.

**`QA_DIR = data/qa/`.** Created at startup (`mkdirSync` recursive, alongside `SCREENSHOTS_DIR`). Holds axe JSON, HAR captures, Lighthouse JSON, console+network logs, persisted Playwright `storageState` files (`auth-<name>.json`). Same append-only philosophy — **never auto-prune**. If size becomes a problem, add a `qa` kind to `VALID_DELETE_KINDS`/`describeDelete()`/`executeDelete()`. Don't drop artifacts into `data/screenshots/` — the two directories serve different roles (visual evidence vs structured forensic data).

**Telegram message size.** `sendLong()` chunks at ≤3800 chars, splitting on the last newline before the limit when possible, and steps the cut back by one if it would land between the high and low halves of a UTF-16 surrogate pair (so emoji don't get cut in half). Telegram's hard cap is 4096; the headroom covers the optional `[tools: ...]\n\n` header and the 🔇 silent prefix.

**Long-running turns.** `processPrompt()` schedules a recurring `replyWithChatAction("typing")` every 4s and clears it in a `finally` block, since Telegram's typing indicator otherwise expires after ~5s and a long Claude run looks frozen. If you restructure the function, keep the `finally`-bound clearInterval — leaking the interval would spam Telegram with typing actions per chat.

**Path semantics.** `/cd <path>` resolves relative to the chat's current `s.cwd`, **not** `process.cwd()` — `/cd ./sub` moves into a subdirectory of where the chat already is. Don't change this back to `resolve(arg)`.

**Auth check pattern.** Every handler starts with `if (!authorized(ctx)) return;` (or sends a denial). When adding handlers, replicate this — there is no middleware doing it for you.

## Notes for changes

- `data/` and `.env` are gitignored. Don't commit them.
- Comments and user-facing strings in `bot.js` are mostly Bulgarian (the owner's language). Keep new user-facing strings in Bulgarian; code comments in either language are fine.
- The SDK message shape (`msg.type`, `msg.message.content`, `msg.session_id`) comes from `@anthropic-ai/claude-agent-sdk`. If you touch the iteration loop, verify against the installed version's exports — check `node -e "console.log(Object.keys(require('@anthropic-ai/claude-agent-sdk')))"` first.
