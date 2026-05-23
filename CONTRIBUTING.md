# Contributing

Thanks for considering a contribution! This is a small, opinionated project — please read this file and [`CLAUDE.md`](CLAUDE.md) before opening a PR. `CLAUDE.md` is the canonical map of *why* the design is the way it is, and most "obvious" cleanups have a hidden invariant behind them.

## Project conventions

### Single file, no build step
The whole bot lives in [`bot.js`](bot.js) (~1350 lines). There is no TypeScript, no bundler, no transpiler, no hot-reload. ESM + Node ≥ 20.6 (uses native `--env-file`).

If a change wants to introduce a build step or split into a multi-package layout, please open an issue first to discuss — the single-file constraint is intentional.

### Language conventions (per the maintainer's style)
- **User-facing strings** (Telegram replies, errors, command help) → **Bulgarian**.
- **Code, identifiers, log lines, console output, commit messages** → **English**.
- Domain terms that already exist in English in the maintainer's other projects (e.g. `transcript`, `session`, `pinned`) stay English even in user-facing strings.

If you add a new user-facing string and don't speak Bulgarian, write it in English in the PR and we'll translate it before merging.

### Hard invariants — do not relax these
These are explicitly called out in `CLAUDE.md`. PRs that touch them without a strong rationale will be sent back.

1. **`transcript.jsonl` is append-only.** Never truncate, rotate, or rewrite it. Only `/delete transcript` (with two `/confirm`s) can remove it.
2. **`/delete` requires two `/confirm`s within 5 minutes.** Don't lower the count, don't skip the in-memory `pendingDeletes` token, don't add code paths that bypass the flow.
3. **`pendingDeletes` is in-memory only.** A restart kills pending requests. This is the desired safety property — don't persist it.
4. **Every handler must call `authorized(ctx)` first.** There is no global middleware doing this for you.
5. **`runPrompt(ctx, prompt, opts?)` is the only entry point that may call `processPrompt`.** Direct calls would skip per-chat serialization and abort-on-new-prompt logic.
6. **`saveState()` writes go through the `saveStateChain`.** Never call `writeFile` directly on `STATE_FILE`. Never reuse a fixed `.tmp` filename.
7. **`/new` and `/cd` archive — they don't delete.** They null `currentSessionId`; the old ID stays in `sessionHistory` and remains resumable.
8. **Memory injection only fires when `currentSessionId === null`.** Resumed sessions have full original context; re-injecting burns tokens for nothing.
9. **`memoryCacheKey` invalidation.** Any new writer to `MEMORY_FILE` must either go through `appendMemoryEntry()` or invalidate the cache key after writing — otherwise readers see stale memory.
10. **`CLAUDE_PERMISSION_MODE` defaults to `bypassPermissions`.** The bot has no UX to forward permission prompts back to Telegram. Don't change the default.

### Design defaults (lean)
- Don't add features, refactor, or introduce abstractions beyond what the task requires.
- Don't add error handling or fallbacks for scenarios that can't happen. Trust internal code.
- Don't add comments that say *what* the code does. Add a comment only when the *why* is non-obvious.
- Don't write planning, decision, or analysis docs unless asked.
- Prefer editing existing files to creating new ones.

### Adding a new delete kind
If you add a new destructive kind, extend **all three**:
- `VALID_DELETE_KINDS` (the list)
- `describeDelete()` (the human-readable preview shown to the user)
- `executeDelete()` (the actual unlink/clear)

### Adding a new handler
Replicate the auth check at the top:
```js
bot.command("foo", async (ctx) => {
  if (!authorized(ctx)) return;          // or send a denial
  // ...
});
```
And if the handler invokes Claude, route it through `runPrompt(ctx, prompt, opts?)` — never call `processPrompt` directly.

## Development workflow

```bash
git clone https://github.com/<your-fork>/tsetsobot.git    # replace <your-fork> with your GitHub username
cd tsetsobot
npm install
cp .env.example .env
# edit .env
npm start
```

There are no tests and no linter. Verify changes by running the bot against a test Telegram chat.

## Pull requests

- Keep PRs focused. One logical change per PR.
- Reference the relevant section of `CLAUDE.md` if you're touching something it warns about.
- If you add a new env var, document it in both [`README.md`](README.md) and [`.env.example`](.env.example).
- If you change the message-loop iteration over the SDK's async iterator, verify against the installed SDK version's exports first:
  ```bash
  node -e "console.log(Object.keys(require('@anthropic-ai/claude-agent-sdk')))"
  ```

## Reporting bugs

Open a GitHub issue with:
- Node version (`node --version`)
- OS / Windows version
- `claude --version`
- Steps to reproduce
- Relevant excerpt from `data/transcript.jsonl` (redact tokens/secrets)

For security issues, **do not** open a public issue — see [`SECURITY.md`](SECURITY.md).

## Code of conduct

Be kind. Assume good intent. The maintainer's first language is Bulgarian — English isn't required to be perfect.
