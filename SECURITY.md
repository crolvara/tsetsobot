# Security policy

> ⚠️ **This bot is the equivalent of giving someone an SSH session into your PC.** Anyone whose Telegram numeric ID is in `TELEGRAM_ALLOWED_USER_IDS` can run arbitrary code on the machine, with `permissionMode: bypassPermissions` enabled by default. Treat the allow-list and the bot token as production credentials.

## Threat model

The bot has exactly **one** authentication boundary: the `TELEGRAM_ALLOWED_USER_IDS` allow-list. Every message handler short-circuits with *"Достъпът е отказан"* if the sender is not on the list. There is no per-tool gate, no audit prompt, no second factor.

If any of the following happens, the attacker has full code execution on the host:
- The Telegram bot token leaks (someone else can impersonate the bot, but more importantly can reuse it to call Telegram's Bot API and read incoming messages).
- An attacker compromises an authorized Telegram account.
- An attacker convinces an authorized user to forward a malicious message into the bot's chat (the bot doesn't distinguish forwarded text from typed text).
- A new handler is added without an `authorized(ctx)` check.

## What the bot can do once it accepts a prompt
- Run any command via `Bash` (PowerShell or bash) on the host.
- Read, edit, write any file the user account can.
- Take desktop screenshots of whatever is on screen.
- Click and type on the desktop via PowerShell P/Invoke (`SetCursorPos`, `mouse_event`, `WScript.Shell.AppActivate`, `SendKeys`).
- Drive a real browser via Playwright (`headless:false`), including opening URLs the user is logged into.
- Open URLs in the user's default browser via `cmd /c start`.

## Hardening recommendations

If you publish this code or run it on a shared/work machine:

1. **Keep `TELEGRAM_ALLOWED_USER_IDS` minimal.** Only your own ID. No support engineers, no shared accounts.
2. **Don't commit `.env`.** It's already in `.gitignore`. Double-check before pushing.
3. **Enable Telegram 2FA** on every authorized account.
4. **Rotate `TELEGRAM_BOT_TOKEN`** if you suspect leakage. `/revoke` in @BotFather generates a new one and invalidates the old.
5. **Run on a dedicated user account** with limited filesystem access if you can - otherwise the bot has access to *everything* in `%USERPROFILE%`.
6. **Review `CLAUDE_WORKING_DIR`.** The default cwd seeds where the assistant looks first. Pointing it at a project directory keeps the surface narrower than pointing it at `C:\Users\you\`.
7. **Inspect `data/transcript.jsonl` periodically.** It's the audit log - every prompt, every tool call, every result is there.
8. **Don't relax `CLAUDE_PERMISSION_MODE`.** Setting it to `default` would make the bot hang on tool prompts (no UX to forward), but switching to `acceptEdits` would block on file edits - neither is useful, and `bypassPermissions` is the only mode the bot is designed around. The trade-off is that the assistant has full agency once you let it in.

## Reporting a vulnerability

**Please don't open a public GitHub issue for security problems.**

Email the maintainer directly: **tsvetoslavkonishev@gmail.com**

Include:
- A description of the issue.
- Steps to reproduce, ideally with a minimal proof-of-concept.
- The version / commit you're testing against.
- Whether it requires an authorized user (i.e. an attacker on the allow-list) or works without authorization.

I'll acknowledge within a few days, work on a fix, and credit you in the release notes (unless you prefer to remain anonymous).

## Out of scope

The following aren't considered vulnerabilities for this project - they're documented design choices:
- Authorized users can run arbitrary code on the host. **That's the whole product.**
- `permissionMode: bypassPermissions` is the default. Same reason.
- `data/transcript.jsonl` grows forever. Append-only is a hard guarantee.
- `pendingDeletes` is lost on restart. Intentional - a restart should kill in-flight destructive operations, not preserve them.
- `/new` may fail to delete some Telegram messages. Telegram's API only allows bots to delete messages within ~48 h, and the tracked-message list is in-memory.
