# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Telegram bot that bridges chat messages on a phone to a Claude Code session running on this Windows PC. Authorized Telegram users send a message → it becomes a prompt to the Claude Agent SDK with `permissionMode: "bypassPermissions"` → assistant text and tool-use summary are sent back. The bot effectively gives its owner remote terminal access to Claude Code from anywhere; treat any change to authentication, permission gating, or the allowed-user list as security-critical.

## Run / dev commands

- `npm start` - launches the bot. Internally runs `node --env-file=.env bot.js`, so Node ≥ 20.6 is required (uses native `--env-file`, no `dotenv` dep).
- `start.bat` - Windows launcher. Refuses to start without `.env`; on first run does `npm install` + `npx playwright install chromium`; then runs `npm start` in an **auto-restart loop**: exit code 0 (intentional stop) ends the loop, anything else restarts after 10s. Keep this contract: `gracefulShutdown(signal, exitCode)` exits 1 for `uncaughtException` and for a fatal `bot.start()` rejection (invalid token, 409 Conflict), 0 for SIGINT/SIGTERM. The file must stay CRLF (`.gitattributes` pins `*.bat eol=crlf`).
- No tests, no linter, no build step.

There is no hot-reload - restart the process after editing `bot.js`.

## Required environment (`.env`)

- `TELEGRAM_BOT_TOKEN` - from @BotFather. Throws on startup if missing.
- `TELEGRAM_ALLOWED_USER_IDS` - comma-separated Telegram numeric user IDs. Throws if empty. **Every message handler short-circuits with "Достъпът е отказан" if the sender is not in this set** - this is the only auth boundary.
- `CLAUDE_WORKING_DIR` - default `cwd` for spawned Claude sessions. Falls back to `process.cwd()`.
- `CLAUDE_PERMISSION_MODE` - passed straight to `ClaudeAgentOptions.permissionMode`. Defaults to `bypassPermissions` because the bot has no UX to forward permission prompts back to Telegram; switching to `acceptEdits` or `default` will hang on any tool that needs approval.
- `CLAUDE_SETTING_SOURCES` - `settingSources` for every `query()`. Default `user,project,local`; `none` disables. **The SDK default is no sources at all**, which means no `~/.claude/CLAUDE.md`, no project `CLAUDE.md`/`.claude/rules`, no skills. Don't drop this option from `query()`.
- `BOT_MEMORY=1` - enables cross-conversation memory injection (off by default). `OPENAI_API_KEY` / `WHISPER_LANGUAGE` - voice transcription.

The Claude Agent SDK uses the `claude` CLI under the hood, so the machine must have `claude` installed and authenticated (Pro/Max login or `ANTHROPIC_API_KEY`).

## Architecture (single file: `bot.js`)

Everything lives in `bot.js`. The structure to keep in mind:

**State model.** A single in-memory object `chats` (keyed by Telegram chat ID, not user ID) mirrors `data/state.json`:
```
{ currentSessionId, cwd, sessionHistory: [sessionId, ...], sessionCwds: { sessionId: cwd } }
```
`sessionCwds` exists because Claude Code stores sessions per cwd: a session resumes only from the directory it started in. `processPrompt` snapshots `runCwd` at start and records it for the captured session ID; `/resume` switches `s.cwd` back to the recorded directory. It is a side map (not objects inside `sessionHistory`) so old `state.json` files stay valid; `normalizeChat()` fills missing fields on load. Legacy IDs have no recorded cwd; if one fails with "No conversation found", the pointer is dropped and the user is told the session is not in the current directory.

`chatState(chatId)` lazily creates an entry. `loadState()` runs once at startup and tolerates a corrupt `state.json` by logging and resetting to empty (the bot must not refuse to start because of a bad state file). `saveState()` does an atomic write to a unique tmp filename (`state.json.<pid>.<counter>.tmp` → `rename`) **and all calls are serialized through a shared promise chain** so concurrent saves can't interleave or clobber a shared tmp file. Never use `writeFile` directly on `STATE_FILE`, never collapse the chain to fire-and-forget, and never reuse a fixed `.tmp` filename.

**Per-chat run management with abort-on-new-prompt.** `processPrompt()` is **not** safe to run concurrently for the same chat: two prompts arriving close together would both observe `currentSessionId === null`, both inject memory, and race on `s.currentSessionId`/`sessionHistory` writes. So every entry point that calls `processPrompt` (text, `/silent`, photo/document/voice handlers and scheduled ticks) goes through `runPrompt(ctx, prompt, opts?)` instead of calling `processPrompt` directly. Any new handler that invokes `processPrompt` must do the same.

**Grammy update handlers must call `startPrompt()`, never `await runPrompt()`.** `bot.start()` processes updates strictly sequentially (it awaits each handler before fetching the next), so awaiting the run inside a handler blocks every later message, including `/stop`, until Claude finishes, and the abort-on-new-prompt logic never fires. `startPrompt()` is a fire-and-forget wrapper with its own error reply. Non-update callers (scheduled tasks) may still `await runPrompt()`.

**Session-pointer epoch.** Because commands now run while a turn is in flight, `/new`, `/cd`, `/resume` and `/confirm` (delete) call `bumpSessionEpoch()` right after `abortActiveRun()`. `processPrompt` records the epoch at start and writes its captured `session_id` into `currentSessionId` only if the epoch is unchanged; it still appends the ID to `sessionHistory`. Without this, the aborted run's catch path (which executes after the command handler) would overwrite the pointer the command just set. Any new command that repoints `currentSessionId` must bump the epoch too. The epoch does not stop the dying run from appending to `sessionHistory`, so `/confirm` additionally awaits `waitForRunSettled()` before `executeDelete()`; otherwise a deleted session ID would be re-added.

**Shutdown order.** `gracefulShutdown()` sets `isShuttingDown` (which makes `runPrompt` refuse new runs, including scheduled ticks), stops polling, aborts runs, waits up to 5s for chains to settle, flushes state/log chains, then exits. A second SIGINT/SIGTERM force-exits.

**Media handlers stay in the update queue** (download / Whisper must finish before the prompt exists, and it preserves message order), so every `fetch` there carries `AbortSignal.timeout(...)` (all downloads go through `downloadTelegramFile()`). A fetch without a timeout would freeze the whole bot, `/stop` included.

**Albums (media groups).** Photos and documents share `handleIncomingMedia()`. Items with a `media_group_id` are collected in `mediaGroups` and sent as **one** prompt after a 1.5s debounce; otherwise every album item would abort the previous one and the caption (only on the first item) would be lost. The `pending` counter arms the timer only when no item of the group is still downloading. Rate limiting counts an album once. Any document type is accepted (≤20MB); images sent "as file" are labelled as photos. File names go through `sanitizeFileName()` (Windows-reserved chars, `:` = NTFS alternate data stream, device names like `CON`).

**Scheduled tasks** (`/schedule`) are in-memory, chat-scoped (list/remove only see the current chat) and capped at `MAX_SCHEDULE_MINUTES` because `setInterval` turns any delay above 2^31-1 ms into 1 ms. A tick claims the chat with `runPrompt()` **synchronously right after** `hasActiveRun()`; an `await` in between would let a user message start in the gap and the tick would abort it.

`runPrompt` does two things: (1) it chains per-chat through `chatRuns.get(id).chain` so state writes from one run fully settle before the next starts; (2) when a new prompt arrives while another is in flight or queued, it calls `abort()` on the previous run's `AbortController` and sends `⏹ Спрях предишната команда.` to the chat. The aborted run's `query()` iterator throws `AbortError`, which `processPrompt` catches separately (logged as `kind:"aborted"`, no error reply, **no memory write** - half-finished turns must not pollute `memory.jsonl`). Any `session_id` captured before the abort is still persisted, so `/resume` keeps working and the transcript stays complete. Rapid-fire case (msg2 queued, msg3 arrives before msg2 starts): msg2's controller is already aborted at the top of its `.then()` callback and it skips silently - only msg3 runs. Different chats run independently.

The `abortController` is passed to `query({ options })` - that's the SDK's documented hook for cancellation. Don't try to break out of the `for await` loop manually; the SDK needs the signal to clean up its child process.

**Session continuity.** The Claude Agent SDK assigns a fresh `session_id` on the first turn; we capture it from `system` and `result` messages in the `query()` async iterator and pass it back as `options.resume` on the next prompt. The current session ID is also pushed (deduped) into `sessionHistory`, which is the source of truth for `/sessions` and `/resume`.

**Append-only memory is a hard guarantee.** This is the central invariant of the codebase, requested explicitly by the owner:
- `data/transcript.jsonl` is append-only. Every prompt, every assistant message (text + tool_use blocks with their inputs), every tool_result, every `result` (with cost/turns/duration), every command, and every delete request/execution gets a JSON line via `logEvent()`. **Never truncate, rotate, or rewrite this file.** It is the source of truth. The one transformation: `redactBinary()` replaces inline base64 payloads in tool_results (screenshots Claude `Read`, PDFs) with `{ omitted, bytes, sha256, media_type }`, because a single QA pass would otherwise append megabytes per turn. The event and all text stay complete; the binary is still on disk.
- `/new` and `/cd` do **not** discard the previous `currentSessionId` - they only null the active pointer. The old ID stays in `sessionHistory` and remains resumable.
- `/new` also wipes the visible Telegram chat by calling `purgeTrackedMessages()`. A grammy API transformer + incoming-message middleware push every `message_id` (bot's outgoing replies *and* the authorized user's own messages) into an in-memory list per chat, capped at `MAX_TRACKED` (1000). A grammy transformer receives the raw `ApiResponse` (`{ ok, result }`), so the ID is read from `res.result.message_id` (arrays for `sendMediaGroup`), never from `res.message_id`. On `/new` we snapshot+reset the list and bulk-delete with `bot.api.deleteMessages()` in chunks of 100 (falling back to single `deleteMessage` per chunk on error), ignoring failures (Telegram only allows bots to delete within ~48h). Bulk matters: `/new` runs in the sequential update queue, and 1000 single calls would block `/stop`. The list is **not** persisted - restart loses pending IDs, those messages stay in the chat. This is intentional: deleted-message tracking is ephemeral cleanup, not audit data; `transcript.jsonl` remains the authoritative log.
- The only code path that removes data is `executeDelete()`, and it is only reachable via `/delete <kind> [target]` followed by **two** `/confirm <token>` messages from the same chat within 5 minutes. `pendingDeletes` is intentionally in-memory only - a restart kills pending requests, which is the desired safety property. A periodic sweep (`setInterval` with `.unref()`) GCs expired tokens but is purely opportunistic; the per-call TTL check in `/confirm` is still the source of truth. The token is removed from `pendingDeletes` **before** `await executeDelete(p)` so a stray third confirm during execution can't re-enter. **Do not persist `pendingDeletes`, do not lower the confirmation count, do not move the `pendingDeletes.delete(token)` call back to after `executeDelete`, and do not add code paths that bypass this flow.**
- Valid delete kinds: `session <id>`, `chat-state`, `transcript`, `memory`, `pinned`, `all`. Adding a new one means extending both `VALID_DELETE_KINDS`, `describeDelete()`, and `executeDelete()`.

**Cross-conversation memory.** Two derived files build a context dossier that gets injected into *new* Claude sessions so the assistant remembers prior Telegram conversations:
- `data/memory.jsonl` - append-only Q/A entries written by `appendMemoryEntry()` after every successful turn. Per-entry assistant text is truncated to `MEM_ENTRY_A_CAP` (800 chars); the empty-reply UI placeholder is **not** persisted (memory stores the raw assistant text, possibly empty). This file is a *derived view* over `transcript.jsonl` - never treat it as authoritative; transcript holds the full untruncated history.
- **Memory cache.** `loadMemoryEntries()` caches the parsed array in process memory and re-reads only when `stat(MEMORY_FILE)` (size+mtime) changes. `appendMemoryEntry()` keeps the cache in sync by pushing the new entry and refreshing the cache key. If you add another writer to `MEMORY_FILE`, it **must** either go through `appendMemoryEntry()` or invalidate `memoryCacheKey` after writing - otherwise readers will see stale memory.
- `data/memory-pinned.md` - append-only file written by `/remember <text>`. User-curated facts always included in the injected memory.
- `buildMemoryPrompt(chatId)` composes a markdown block with **hard cap `MEM_TOTAL_CHAR_CAP` (10000 chars ≈ 2500 tokens)**, tiered: pinned (2000) + recent detailed (6000, newest first) + older compressed one-liners (2000). Anything past the older cap is acknowledged as "_…и още N по-стари записа в transcript.jsonl_" - never silently dropped.
- Injection happens **only when `currentSessionId` is null** (truly new session). Resumed sessions (`/resume <id>`) already have full original context - re-injecting would be redundant and would burn tokens. Do not change this without weighing the cost.
- The injection mechanism is `options.systemPrompt = { type: "preset", preset: "claude_code", append: <memText> }`. This is the SDK's idiomatic way to extend Claude Code's default system prompt; do not replace it with a bare string (would lose Claude Code's tool instructions).

**`/silent <prompt>` skips memory write but not audit.** Both `bot.on("message:text")` and `bot.command("silent")` route through `processPrompt(ctx, prompt, { skipMemory })`. The flag only suppresses `appendMemoryEntry()` - `logEvent()` still records the prompt with a `silent: true` marker so the transcript audit trail stays complete. Replies in silent mode are prefixed with 🔇 in Telegram. Use this for meta-admin tasks (CLAUDE.md edits, one-off curiosity) that would pollute the rolling memory.

**Vision, web & input - natural-language, no slash commands.** The bot deliberately has *no* `/see`/`/web`/`/open`/`/click`/`/type` commands. Instead the assistant is told, every turn, that it can:
- Take a desktop screenshot via `Bash` + PowerShell+`System.Drawing` and save into `data/screenshots/`.
- Take a webpage screenshot via the scripts in `scripts/` (Chromium is installed via `npx playwright install chromium`).
- **Drive a webpage** (click / fill / press / navigate) via Playwright with `headless:false` so the user can watch.
- Open a URL in the user's default browser via `Bash` `cmd /c start "" <url>`.
- **Click anywhere on the desktop** via PowerShell P/Invoke to `user32.dll` (`SetCursorPos` + `mouse_event`). Flag pairs: `2/4` = left down/up, `8/16` = right down/up. Coordinates come from screenshot+Read+visual identification - there is no OCR helper.
- **Type on the desktop** via PowerShell `WScript.Shell.AppActivate(<title-substring>)` to focus + `[System.Windows.Forms.SendKeys]::SendWait('...')`. SendKeys is ASCII-shortcut friendly but unreliable for Unicode/Cyrillic; for those, the assistant falls back to clipboard-paste (`Set-Clipboard` + Ctrl+V).
- **Send a photo into the Telegram chat** by inserting `[[PHOTO: <absolute_path>]]` markers anywhere in the textual reply.

Mechanics: `processPrompt()` always builds `systemPrompt = { type:"preset", preset:"claude_code", append: [TELEGRAM_CAPABILITIES, AI_COMPANY_PLAYBOOK, QA_PLAYBOOK].join("\n\n") + memory? }` (memory only with `BOT_MEMORY=1`). All blocks are **static** template literals - interpolated **once at module load** (paths to `SCREENSHOTS_DIR`/`QA_DIR` are baked in, not re-evaluated per turn) - so they cache well after the first use. `TELEGRAM_CAPABILITIES` is the minimal `[[PHOTO]]` marker note; `QA_PLAYBOOK` is the senior-QA persona block (see "QA persona" section below). Memory is appended only for fresh sessions (resumed sessions already have full context).

Why PowerShell P/Invoke over `nut.js`/`robotjs`. The native-binding alternatives need MSVC build tools and break on Node major upgrades. PowerShell + `user32.dll` is zero-install, ships with every Windows, and the templates are robust enough for the bot's interactive use. If a future need demands sub-pixel accuracy, multi-monitor coordinates, or proper Unicode keyboard input, that's the moment to consider a native lib - not before.

Output side: `sendReply()` replaces `sendLong()` for the assistant's reply. It scans for `\[\[PHOTO:\s*([^\]\r\n]+?)\]\]`, splits the text at each marker, and emits `replyWithPhoto(InputFile(path))` interleaved with the surrounding text chunks (still chunked by `sendLong` for the textual parts). If `sendPhoto` rejects (>10MB, or width+height >10000px, which every long full-page screenshot hits) it retries as `replyWithDocument`. A missing file or a failed document send is reported as `(не успях да пратя <path>: <err>)` and the rest of the message continues. The `[tools: ...]` header is compacted to `Name×N`; a non-`success` result subtype (e.g. `error_max_turns`) adds a ⚠️ line.

**Why this design over slash commands.** The owner explicitly chose natural language - "просто кажи му какво искаш". Slash commands duplicated logic the assistant could already drive itself via `Bash` + `Read`. The marker convention is the one piece the bot still has to mediate, because the assistant cannot push a binary photo into Telegram on its own.

Screenshots accumulate in `data/screenshots/` indefinitely. Same append-only philosophy as `transcript.jsonl` - don't auto-prune. If size becomes a problem, add a `screenshots` kind explicitly to `VALID_DELETE_KINDS`/`describeDelete()`/`executeDelete()`.

**QA persona - senior manual tester always layered on.** `QA_PLAYBOOK` is a ~7000-char static block (~1700 tokens) appended to the system prompt of every turn alongside `TELEGRAM_CAPABILITIES`. It encodes a 20-year senior QA tester: adversarial mindset, four test-design techniques (EP, BVA, decision tables, state transitions, pairwise), exploratory heuristics (SFDIPOT, FCC CUTS VIDS, CRUD-Z), a 10-category bug taxonomy (functional / UI / perf / security / a11y / i18n / compat / data / errors / edge inputs), a structured Bulgarian bug-report template, and **five recipes** that produce evidence (not just screenshots). A-C are real scripts in `scripts/`, called by absolute path (`node "<bot>/scripts/x.mjs" ...`), each printing one JSON line with absolute artifact paths:
- **Recipe A** `scripts/qa-pass.mjs <url> [--auth name] [--network slow3g|offline] [--headless]` - console errors + `pageerror` + `requestfailed` + 4xx/5xx, viewport **and** full-page screenshots, axe-core audit, HAR. A navigation failure is recorded as `navError` (a finding), not a crash. The model must then `Read` the screenshot, the axe JSON and the console JSON.
- **Recipe B** `scripts/viewports.mjs` - 320/390/768/1440/2560 (DPR 2 only up to 1024px).
- **Recipe C** `scripts/save-auth.mjs <login-url> <name> [--until substr]` - saves `storageState`; finishes on URL match / leaving the login page / window close / timeout, re-saving every 2s. **There is no stdin** in the agent's Bash tool, so nothing may wait for Enter.
- **Recipe D** - `npx --yes lighthouse` (no local install, ~30s).
- **Recipe E** - `--network slow3g|offline` on Recipe A (CDP `Network.emulateNetworkConditions`).

**Why scripts, not `node -e` one-liners:** `import("playwright")` inside `node -e` resolves from the **cwd**, i.e. from whatever project the chat `/cd`-ed into, and fails there. A file in `scripts/` resolves from its own location, the bot's `node_modules`, so it works from any cwd. Paths in the prompt use `fwd()` (forward slashes) for Git Bash. `scripts/_lib.mjs` holds shared arg parsing, URL/auth-name validation and `gotoSettled()` (`load` + best-effort `networkidle`, since long-polling pages never go idle).

`@axe-core/playwright` is a **devDependency** that `qa-pass.mjs` imports from the bot's `node_modules/`. Keep it.

**`QA_DIR = data/qa/`.** Created at startup (`mkdirSync` recursive, alongside `SCREENSHOTS_DIR`). Holds axe JSON, HAR captures, Lighthouse JSON, console+network logs, persisted Playwright `storageState` files (`auth-<name>.json`). Same append-only philosophy - **never auto-prune**. If size becomes a problem, add a `qa` kind to `VALID_DELETE_KINDS`/`describeDelete()`/`executeDelete()`. Don't drop artifacts into `data/screenshots/` - the two directories serve different roles (visual evidence vs structured forensic data).

**Telegram message size.** `sendLong()` chunks at ≤3800 chars, splitting on the last newline before the limit when possible, and steps the cut back by one if it would land between the high and low halves of a UTF-16 surrogate pair (so emoji don't get cut in half). Telegram's hard cap is 4096; the headroom covers the optional `[tools: ...]\n\n` header and the 🔇 silent prefix.

**Long-running turns.** `processPrompt()` schedules a recurring `replyWithChatAction("typing")` every 4s and clears it in a `finally` block, since Telegram's typing indicator otherwise expires after ~5s and a long Claude run looks frozen. If you restructure the function, keep the `finally`-bound clearInterval - leaking the interval would spam Telegram with typing actions per chat.

**Path semantics.** `/cd <path>` resolves relative to the chat's current `s.cwd`, **not** `process.cwd()` - `/cd ./sub` moves into a subdirectory of where the chat already is. Don't change this back to `resolve(arg)`.

**Auth check pattern.** Every handler starts with `if (!authorized(ctx)) return;` (or sends a denial). When adding handlers, replicate this - there is no middleware doing it for you. `authorized()` also requires `ctx.chat.type === "private"`: in a group every member would see Claude's full output even though only the owner can trigger it.

**Subagents / AI team.** `loadSubagents()` parses `agents/*.md` once at startup (scalars + inline or block lists) into the SDK `agents` map (orchestrator excluded; it is the main session) plus `AGENT_META` for `/team` and the generated team table in `AI_COMPANY_PLAYBOOK`, so neither can drift from what is registered. `AgentDefinition` has no `skills` field, so `skills:` is honoured by appending a "load these skills" line to the agent prompt and adding `Skill` to a restricted tool list; other unknown keys (e.g. `memory`) are logged as ignored. Edits to `agents/` need a restart.

**Team workspace is per project.** The orchestrator and agents use `workspace/` relative to the session cwd (the project), so specs/tasks/reviews are versioned with the project. The bot's own `workspace/` is only the template (`WORKSPACE_TEMPLATE_DIR`). `/tasks` reads `<s.cwd>/workspace/tasks/`.

**`/github`.** All git/gh calls use `execFile` arg arrays (no shell). `commit` inspects `git status --porcelain -z` first and refuses if any added/modified file matches `SENSITIVE_FILE_RE` (`.env*` except templates, keys, credentials...), then lists the committed files. `branch` validates the name (`check-ref-format`, no leading `-`). `push` refuses on detached HEAD. `pr` omits `--base` so gh uses the repo's default branch. Successful commit/push/pr are logged to the transcript.

**`/cost`** shows the SDK-reported `total_cost_usd` summed since process start (in-memory). With a Pro/Max login it is an estimate, not a charge.

**Telegram text** is sent without `parse_mode`. Don't add `**bold**`: it shows literally, and switching to Markdown/HTML would require escaping every dynamic value (paths with `_`, `*`).

## Notes for changes

- `data/` and `.env` are gitignored. Don't commit them.
- Comments and user-facing strings in `bot.js` are mostly Bulgarian (the owner's language). Keep new user-facing strings in Bulgarian; code comments in either language are fine.
- The SDK message shape (`msg.type`, `msg.message.content`, `msg.session_id`) comes from `@anthropic-ai/claude-agent-sdk`. If you touch the iteration loop, verify against the installed version's exports - check `node -e "console.log(Object.keys(require('@anthropic-ai/claude-agent-sdk')))"` first.
