# Synthetic five-week rate world

This world is synthetic. The Claude transcript files mirror the committed Claude Code 2.1.325 fixture. The Codex rollout files mirror the committed Codex 0.152.0 token count and rate limit shape, with the model context shape from 0.166.0. `statusline-payloads.json` mirrors the documented status line JSON shape.

`known-totals.json` pins the weekly token rates, cost rates, four-week median, current trend, reset week, drift cause, latest quota rows, reset-since-observed row and history gap. Never-kept fields contain `NEVER_STORE` sentinels.

From a clean clone after `pnpm install`, run `pnpm fixtures:four-weeks -- <folder>`. The Node builder copies the fixture homes to a temporary folder, scans both readers, captures each status line payload at its recorded time through the engine function, and writes the resulting store to the requested folder.
