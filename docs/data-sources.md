# Data sources

## Local files

AI Plan Audit reads Claude Code transcript files.
It keeps model names, token counts, times and session links.
The Claude Code statusline hook keeps only reported rate-limit percentages and reset times.

AI Plan Audit reads Codex session logs, including archived and compressed files.
It keeps usage figures and related details from those logs.
Where Codex's log database exists, AI Plan Audit copies it whole on your machine for reading and tries to remove the copy afterwards.
Codex can copy a session's running totals into its fork's log; the tool counts each response once, whichever file it reads first.

Cursor token counts come from its local logs and are not billed figures.
A Cursor usage export can add billed figures for the period it covers.
The whole Cursor database is copied on your machine for reading, holding message text, sign-in keys and account email until removal; AI Plan Audit saves none of these to its store and tries to remove each copy afterwards.
A copy can remain if removal fails, and `aiplanaudit doctor` counts leftover copy folders.

## Stored data

Usage is kept in `store.db` in AI Plan Audit's data folder on your machine.
Source and project paths are kept only as hashes, which let someone holding the store confirm a guessed path.

Prompt and reply text are read in memory and not kept.
AI Plan Audit never saves credentials to its store or sends them.
AI Plan Audit never reads keychains, browser cookies, other apps' data or Codex's sign-in, history and config files.

Network requests come from sending telemetry, from update checks and from `prices --check`, when you run it. `quota --fetch` starts Claude Code, which makes its own request to Anthropic.
Telemetry has at most one send run per UTC day, posting one aggregate snapshot for each UTC day: today's and any kept ones, oldest first. After ordinary command output, AI Plan Audit checks for updates at most once every 24 hours with one plain request for the release file. To stop update checks, set `AIPLANAUDIT_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`.

## Check and remove

`aiplanaudit sources` lists the local sources it looks for and whether each was found.

- `aiplanaudit statusline remove` removes the hook.
- `aiplanaudit telemetry off` saves the off choice, clears queued snapshots and replaces the random install id.
- Delete the data folder containing the store shown by `aiplanaudit sources` to remove the store.
- `npm uninstall -g aiplanaudit` removes the installed command.

[Privacy](privacy.md) covers your store, exports and telemetry.
[Reference](reference.md) has the technical details.
